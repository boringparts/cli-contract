import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  CliWriteError,
  defineCli,
  executeCli,
  parseCliInvocation,
} from "@boringparts/cli-contract";
import {
  isNodeBrokenPipe,
  nodeCliOutput,
} from "@boringparts/cli-contract/node";
import { z } from "zod";

import { englishHelpCapability } from "./english-help.ts";

class ControlledWritable extends EventEmitter {
  readonly chunks: string[] = [];
  writeResult = true;
  throwOnWrite: unknown;
  private callback: ((error?: Error | null) => void) | undefined;

  write(chunk: string, callback: (error?: Error | null) => void): boolean {
    if (this.throwOnWrite !== undefined) throw this.throwOnWrite;
    this.chunks.push(chunk);
    this.callback = callback;
    return this.writeResult;
  }

  complete(error?: Error | null): void {
    this.callback?.(error);
  }
}

function asWritable(writable: ControlledWritable): Writable {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test object only simulates the actual write interface of Writable.
  return writable as unknown as Writable;
}

void test("nodeCliOutput routes stdout and stderr to caller-provided Writables", async () => {
  const stdout = new ControlledWritable();
  const stderr = new ControlledWritable();
  const write = nodeCliOutput({
    stdout: asWritable(stdout),
    stderr: asWritable(stderr),
  });

  const stdoutWrite = write({ destination: "stdout", chunk: "out" });
  stdout.complete();
  await stdoutWrite;
  const stderrWrite = write({ destination: "stderr", chunk: "err" });
  stderr.complete();
  await stderrWrite;

  assert.deepEqual(stdout.chunks, ["out"]);
  assert.deepEqual(stderr.chunks, ["err"]);
});

void test("nodeCliOutput awaits the Node Writable async callback and backpressure drain", async () => {
  let completeWrite: ((error?: Error | null) => void) | undefined;
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      completeWrite = callback;
    },
  });
  const stderr = new ControlledWritable();
  const write = nodeCliOutput({
    stdout,
    stderr: asWritable(stderr),
  });
  let settled = false;
  const pending = Promise.resolve(
    write({ destination: "stdout", chunk: "buffered" }),
  ).then(() => {
    settled = true;
  });
  let drained = false;
  stdout.once("drain", () => {
    drained = true;
  });

  await Promise.resolve();
  assert.equal(settled, false);
  completeWrite?.();
  await pending;

  assert.equal(drained, true);
  assert.equal(settled, true);
});

void test("nodeCliOutput still awaits drain when the callback precedes it, and settles only once", async () => {
  const stdout = new ControlledWritable();
  stdout.writeResult = false;
  const stderr = new ControlledWritable();
  const write = nodeCliOutput({
    stdout: asWritable(stdout),
    stderr: asWritable(stderr),
  });
  let settled = false;
  const pending = Promise.resolve(
    write({ destination: "stdout", chunk: "buffered" }),
  ).then(() => {
    settled = true;
  });

  stdout.complete();
  await Promise.resolve();
  assert.equal(settled, false);
  stdout.emit("drain");
  await pending;
  stdout.once("error", () => undefined);
  stdout.emit("error", new Error("late error"));

  assert.equal(settled, true);
  assert.equal(stdout.listenerCount("drain"), 0);
  assert.equal(stdout.listenerCount("error"), 0);
});

void test("nodeCliOutput rejects with the Writable error, callback error, or synchronous throw unchanged", async () => {
  const eventError = Object.assign(new Error("event failure"), {
    code: "EPIPE",
  });
  const errorWritable = new ControlledWritable();
  const stderr = new ControlledWritable();
  const errorWrite = nodeCliOutput({
    stdout: asWritable(errorWritable),
    stderr: asWritable(stderr),
  })({ destination: "stdout", chunk: "out" });
  errorWritable.emit("error", eventError);
  errorWritable.complete(eventError);
  await assert.rejects(
    Promise.resolve(errorWrite),
    (error) => error === eventError,
  );
  assert.equal(errorWritable.listenerCount("drain"), 0);
  assert.equal(errorWritable.listenerCount("error"), 0);

  const callbackError = Object.assign(new Error("callback failure"), {
    code: "EPIPE",
  });
  const callbackWritable = new Writable({
    write(_chunk, _encoding, callback) {
      callback(callbackError);
    },
  });
  await assert.rejects(
    Promise.resolve(
      nodeCliOutput({
        stdout: callbackWritable,
        stderr: asWritable(stderr),
      })({ destination: "stdout", chunk: "out" }),
    ),
    (error) => error === callbackError,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(callbackWritable.listenerCount("drain"), 0);
  assert.equal(callbackWritable.listenerCount("error"), 0);

  const thrown = new Error("synchronous failure");
  const throwingWritable = new ControlledWritable();
  throwingWritable.throwOnWrite = thrown;
  await assert.rejects(
    Promise.resolve(
      nodeCliOutput({
        stdout: asWritable(throwingWritable),
        stderr: asWritable(stderr),
      })({ destination: "stdout", chunk: "out" }),
    ),
    (error) => error === thrown,
  );
  assert.equal(throwingWritable.listenerCount("drain"), 0);
  assert.equal(throwingWritable.listenerCount("error"), 0);
});

void test("isNodeBrokenPipe only detects Node EPIPE evidence and its cause chain", () => {
  const pipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  const nested = new Error("outer", {
    cause: new Error("middle", { cause: pipe }),
  });
  const cyclicA: { cause?: unknown } = {};
  const cyclicB = { cause: cyclicA };
  cyclicA.cause = cyclicB;

  assert.equal(isNodeBrokenPipe(pipe), true);
  assert.equal(
    isNodeBrokenPipe(new CliWriteError({ destination: "stdout", cause: pipe })),
    true,
  );
  assert.equal(isNodeBrokenPipe(nested), true);
  assert.equal(isNodeBrokenPipe(cyclicA), false);
  assert.equal(isNodeBrokenPipe({ code: "ECONNRESET" }), false);
  assert.equal(isNodeBrokenPipe({ code: "ENOSPC" }), false);
  assert.equal(isNodeBrokenPipe({ code: "EIO" }), false);
  assert.equal(isNodeBrokenPipe({ code: "EOF" }), false);
  assert.equal(isNodeBrokenPipe(new Error("EPIPE")), false);
  assert.equal(isNodeBrokenPipe(new Error("broken pipe")), false);
  assert.equal(isNodeBrokenPipe(null), false);
  assert.equal(isNodeBrokenPipe("EPIPE"), false);
});

void test("Node streaming preserves write errors and advances only while the Writable has capacity", async () => {
  let pulled = 0;
  let cleaned = false;
  let declaredFailure = false;
  let beforeSecondRecord: (() => void) | undefined;
  const sharedInput0 = z.object({});
  const cli = defineCli()({
    root: "list",
    help: englishHelpCapability(),

    usageFailureExitCode: 64,
    commands: {
      list: {
        kind: "rootCommand",
        name: "list",
        description: "列出项目",
        input: sharedInput0,

        outputs: (mode) => ({
          default: "structured",
          modes: {
            structured: mode
              .stream({
                records: {
                  item: {
                    description: "项目",
                    schema: z.object({}),
                  },
                },
                failures: {
                  stopped: {
                    description: "Stopped",
                    schema: z.object({}),
                    exitCode: 1,
                  },
                },
                async *handler({ outcome }) {
                  try {
                    pulled += 1;
                    yield outcome.record.item({});
                    beforeSecondRecord?.();
                    pulled += 1;
                    yield outcome.record.item({});
                    return declaredFailure
                      ? outcome.failure.stopped({})
                      : outcome.streamSuccess();
                  } finally {
                    cleaned = true;
                  }
                },
              })
              .structured({
                description: "结构化输出",
              }),
          },
        }),
      },
    },
  });
  const pipe = Object.assign(new Error("closed pipe"), { code: "EPIPE" });
  const stdout = new ControlledWritable();
  const originalWrite = stdout.write.bind(stdout);
  let writes = 0;
  stdout.write = (chunk, callback) => {
    writes += 1;
    const result = originalWrite(chunk, callback);
    if (writes === 1) queueMicrotask(() => stdout.complete());
    else
      queueMicrotask(() => {
        stdout.complete(pipe);
        stdout.emit("error", pipe);
      });
    return result;
  };
  const stderr = new ControlledWritable();

  await assert.rejects(
    executeCli(cli, {
      invocation: parseCliInvocation(cli, []),
      dependencies: undefined,
      write: nodeCliOutput({
        stdout: asWritable(stdout),
        stderr: asWritable(stderr),
      }),
    }),
    (error) => {
      assert.ok(error instanceof CliWriteError);
      assert.equal(error.destination, "stdout");
      assert.equal(error.cause, pipe);
      assert.equal(isNodeBrokenPipe(error), true);
      return true;
    },
  );
  assert.equal(pulled, 1);
  assert.equal(cleaned, true);
  assert.equal(
    stdout.chunks.some((chunk) => chunk.includes("streamSuccess")),
    false,
  );

  pulled = 0;
  cleaned = false;
  const chunks: string[] = [];
  let completeWrite: ((error?: Error | null) => void) | undefined;
  const bounded = new Writable({
    objectMode: true,
    highWaterMark: 2,
    write(chunk: string, _encoding, callback) {
      chunks.push(chunk);
      completeWrite = callback;
    },
  });
  let settled = false;
  const execution = executeCli(cli, {
    invocation: parseCliInvocation(cli, []),
    dependencies: undefined,
    write: nodeCliOutput({ stdout: bounded, stderr }),
  }).then((termination) => {
    settled = true;
    return termination;
  });
  await nextTurn();
  assert.equal(pulled, 1);
  assert.equal(bounded.writableLength, 2);
  assert.equal(settled, false);
  completeWrite?.();
  await nextTurn();
  assert.equal(pulled, 1);
  completeWrite?.();
  await nextTurn();
  assert.equal(pulled, 2);
  assert.equal(cleaned, true);
  assert.equal(settled, false);
  completeWrite?.();
  await nextTurn();
  assert.match(chunks.at(-1) ?? "", /"kind":"streamSuccess"/);
  assert.equal(settled, false);
  completeWrite?.();
  assert.equal((await execution).exitCode, 0);
  assert.equal(chunks.length, 4);

  declaredFailure = true;
  const failedOutput = new Writable({
    write(_chunk, _encoding, callback) {
      completeWrite = callback;
    },
  });
  const failureOutput = new ControlledWritable();
  const declared = executeCli(cli, {
    invocation: parseCliInvocation(cli, []),
    dependencies: undefined,
    write: nodeCliOutput({ stdout: failedOutput, stderr: failureOutput }),
  });
  await nextTurn();
  assert.deepEqual(failureOutput.chunks, []);
  for (let index = 0; index < 3; index++) completeWrite?.();
  await nextTurn();
  assert.equal(failureOutput.chunks.length, 1);
  assert.match(failureOutput.chunks[0] ?? "", /"kind":"failure"/);
  failureOutput.complete();
  assert.equal((await declared).exitCode, 1);

  const defect = new Error("Producer failed");
  beforeSecondRecord = () => {
    throw defect;
  };
  cleaned = false;
  const failing = new Writable({
    write(_chunk, _encoding, callback) {
      completeWrite = callback;
    },
  });
  const rejected = assert.rejects(
    executeCli(cli, {
      invocation: parseCliInvocation(cli, []),
      dependencies: undefined,
      write: nodeCliOutput({ stdout: failing, stderr }),
    }),
    (error) => error === defect,
  );
  await nextTurn();
  assert.equal(cleaned, true);
  completeWrite?.(pipe);
  await rejected;
});

function createStreamProbeCli(options?: {
  readonly waitForNextRecord?: () => Promise<void>;
  readonly onCleanup?: () => void;
  readonly failTerminal?: boolean;
}) {
  const state = { pulled: 0, cleaned: false };
  const cli = defineCli()({
    root: "list",
    help: englishHelpCapability(),
    usageFailureExitCode: 64,
    commands: {
      list: {
        kind: "rootCommand",
        name: "list",
        description: "List items",
        input: z.object({}),
        outputs: (mode) => ({
          default: "structured",
          modes: {
            structured: mode
              .stream({
                records: {
                  item: {
                    description: "Item",
                    schema: z.object({}),
                  },
                },
                failures: {
                  stopped: {
                    description: "Stopped",
                    schema: z.object({}),
                    exitCode: 1,
                  },
                },
                async *handler({ outcome }) {
                  try {
                    state.pulled += 1;
                    yield outcome.record.item({});
                    await options?.waitForNextRecord?.();
                    if (options?.failTerminal) {
                      return outcome.failure.stopped({});
                    }
                    state.pulled += 1;
                    yield outcome.record.item({});
                    return outcome.streamSuccess();
                  } finally {
                    state.cleaned = true;
                    options?.onCleanup?.();
                  }
                },
              })
              .structured({ description: "Structured output" }),
          },
        }),
      },
    },
  });
  return { cli, state };
}

void test(
  "Node streaming distinguishes stderr EPIPE, non-EPIPE write errors, pending-pull EPIPE priority, and handler-thrown EPIPE",
  { timeout: 5000 },
  async () => {
    // 1a. Atomic stderr EPIPE preserves destination === "stderr" even though isNodeBrokenPipe is true.
    const stderrPipe = Object.assign(new Error("stderr EPIPE"), {
      code: "EPIPE",
    });
    const atomicFailureCli = defineCli()({
      root: "check",
      help: englishHelpCapability(),
      usageFailureExitCode: 64,
      commands: {
        check: {
          kind: "rootCommand",
          name: "check",
          description: "Check item",
          input: z.object({}),
          outputs: (mode) => ({
            default: "structured",
            modes: {
              structured: mode
                .atomic({
                  success: { kind: "completion" },
                  failures: {
                    denied: {
                      description: "Denied",
                      schema: z.object({}),
                      exitCode: 1,
                    },
                  },
                  handler: ({ outcome }) => outcome.failure.denied({}),
                })
                .structured({ description: "Structured output" }),
            },
          }),
        },
      },
    });
    const okStdout = new ControlledWritable();
    const brokenAtomicStderr = new Writable({
      write(_chunk, _encoding, callback) {
        callback(stderrPipe);
      },
    });
    await assert.rejects(
      executeCli(atomicFailureCli, {
        invocation: parseCliInvocation(atomicFailureCli, []),
        dependencies: undefined,
        write: nodeCliOutput({
          stdout: asWritable(okStdout),
          stderr: brokenAtomicStderr,
        }),
      }),
      (error) => {
        assert.ok(error instanceof CliWriteError);
        assert.equal(error.destination, "stderr");
        assert.equal(error.cause, stderrPipe);
        assert.equal(isNodeBrokenPipe(error), true);
        return true;
      },
    );

    // 1b. Streamed channel switch from stdout to failing stderr preserves destination === "stderr".
    const streamStderrProbe = createStreamProbeCli({ failTerminal: true });
    const streamOkStdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const brokenStreamStderr = new Writable({
      write(_chunk, _encoding, callback) {
        callback(stderrPipe);
      },
    });
    await assert.rejects(
      executeCli(streamStderrProbe.cli, {
        invocation: parseCliInvocation(streamStderrProbe.cli, []),
        dependencies: undefined,
        write: nodeCliOutput({
          stdout: streamOkStdout,
          stderr: brokenStreamStderr,
        }),
      }),
      (error) => {
        assert.ok(error instanceof CliWriteError);
        assert.equal(error.destination, "stderr");
        assert.equal(error.cause, stderrPipe);
        assert.equal(isNodeBrokenPipe(error), true);
        return true;
      },
    );
    assert.equal(streamStderrProbe.state.cleaned, true);

    // 2. Non-EPIPE stdout write failure (ENOSPC) stops pulling, cleans up generator, omits streamSuccess, and is not broken-pipe.
    const diskFull = Object.assign(new Error("no space left"), {
      code: "ENOSPC",
    });
    const enospcProbe = createStreamProbeCli();
    const enospcChunks: string[] = [];
    let enospcWrites = 0;
    const enospcStdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        enospcChunks.push(chunk.toString("utf8"));
        enospcWrites += 1;
        callback(enospcWrites === 2 ? diskFull : null);
      },
    });
    await assert.rejects(
      executeCli(enospcProbe.cli, {
        invocation: parseCliInvocation(enospcProbe.cli, []),
        dependencies: undefined,
        write: nodeCliOutput({
          stdout: enospcStdout,
          stderr: asWritable(new ControlledWritable()),
        }),
      }),
      (error) => {
        assert.ok(error instanceof CliWriteError);
        assert.equal(error.destination, "stdout");
        assert.equal(error.cause, diskFull);
        assert.equal(isNodeBrokenPipe(error), false);
        return true;
      },
    );
    assert.equal(enospcProbe.state.pulled, 1);
    assert.equal(enospcProbe.state.cleaned, true);
    assert.equal(
      enospcChunks.some((chunk) => chunk.includes("streamSuccess")),
      false,
    );

    // 3. Write failure observed during a suspended pull aborts before yielding further records, cleans up, and wins over late/cleanup errors.
    const pipe = Object.assign(new Error("closed pipe"), { code: "EPIPE" });
    const pendingNext = Promise.withResolvers<void>();
    const cleanupDefect = new Error("cleanup failed");
    const pullAbortProbe = createStreamProbeCli({
      waitForNextRecord: () => pendingNext.promise,
      onCleanup: () => {
        throw cleanupDefect;
      },
    });
    const pullStdout = new ControlledWritable();
    const originalPullWrite = pullStdout.write.bind(pullStdout);
    pullStdout.write = (chunk, callback) => {
      const accepted = originalPullWrite(chunk, callback);
      queueMicrotask(() => pullStdout.complete());
      return accepted;
    };
    const pullExecution = assert.rejects(
      executeCli(pullAbortProbe.cli, {
        invocation: parseCliInvocation(pullAbortProbe.cli, []),
        dependencies: undefined,
        write: nodeCliOutput({
          stdout: asWritable(pullStdout),
          stderr: asWritable(new ControlledWritable()),
        }),
      }),
      (error) => {
        assert.ok(error instanceof CliWriteError);
        assert.equal(error.destination, "stdout");
        assert.equal(error.cause, pipe);
        assert.equal(isNodeBrokenPipe(error), true);
        return true;
      },
    );
    await nextTurn();
    assert.equal(pullAbortProbe.state.pulled, 1);
    assert.equal(pullAbortProbe.state.cleaned, false);
    pullStdout.emit("error", pipe);
    await nextTurn();
    pendingNext.reject(new Error("late producer error"));
    await pullExecution;
    assert.equal(pullAbortProbe.state.pulled, 1);
    assert.equal(pullAbortProbe.state.cleaned, true);
    assert.equal(
      pullStdout.chunks.some((chunk) => chunk.includes("streamSuccess")),
      false,
    );

    // 4. Handler-thrown EPIPE is preserved unchanged (not CliWriteError) and wins over a subsequent pending write error.
    const handlerPipe = Object.assign(new Error("upstream EPIPE"), {
      code: "EPIPE",
    });
    const handlerErrorProbe = createStreamProbeCli({
      waitForNextRecord: () => {
        throw handlerPipe;
      },
    });
    let pendingWriteCallback: ((error?: Error | null) => void) | undefined;
    const handlerChunks: string[] = [];
    const delayedStdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        handlerChunks.push(chunk.toString("utf8"));
        pendingWriteCallback = callback;
      },
    });
    const handlerRejected = assert.rejects(
      executeCli(handlerErrorProbe.cli, {
        invocation: parseCliInvocation(handlerErrorProbe.cli, []),
        dependencies: undefined,
        write: nodeCliOutput({
          stdout: delayedStdout,
          stderr: asWritable(new ControlledWritable()),
        }),
      }),
      (error) => {
        assert.equal(error, handlerPipe);
        assert.equal(error instanceof CliWriteError, false);
        assert.equal(isNodeBrokenPipe(error), true);
        return true;
      },
    );
    await nextTurn();
    assert.equal(handlerErrorProbe.state.pulled, 1);
    assert.equal(handlerErrorProbe.state.cleaned, true);
    pendingWriteCallback?.(diskFull);
    await handlerRejected;
    assert.equal(
      handlerChunks.some((chunk) => chunk.includes("streamSuccess")),
      false,
    );
  },
);
