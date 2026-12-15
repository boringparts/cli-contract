import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";

import { CliWriteError } from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";

import { isSilentStdoutBrokenPipe, runExampleCli } from "../src/main.ts";

function createWritable(options?: {
  readonly onWrite?: (
    chunk: string,
    index: number,
    callback: (error?: Error | null) => void,
  ) => void;
}) {
  const chunks: string[] = [];
  let writes = 0;
  const stream = new Writable({
    decodeStrings: false,
    write(chunk: unknown, _encoding, callback) {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      chunks.push(text);
      writes += 1;
      if (options?.onWrite) {
        options.onWrite(text, writes, callback);
        return;
      }
      callback();
    },
  });
  return { stream, chunks };
}

async function* emptyLogs() {}

void test("isSilentStdoutBrokenPipe matches only CliWriteError on stdout with EPIPE cause evidence", () => {
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  const nestedEpipe = new Error("write failed", { cause: epipe });

  assert.equal(
    isSilentStdoutBrokenPipe(
      new CliWriteError({ destination: "stdout", cause: epipe }),
    ),
    true,
  );
  assert.equal(
    isSilentStdoutBrokenPipe(
      new CliWriteError({ destination: "stdout", cause: nestedEpipe }),
    ),
    true,
  );

  assert.equal(
    isSilentStdoutBrokenPipe(
      new CliWriteError({ destination: "stderr", cause: epipe }),
    ),
    false,
  );
  for (const cause of [
    Object.assign(new Error("disk full"), { code: "ENOSPC" }),
    Object.assign(new Error("io error"), { code: "EIO" }),
    Object.assign(new Error("pipe eof"), { code: "EOF" }),
    new Error("write EPIPE"),
  ]) {
    assert.equal(
      isSilentStdoutBrokenPipe(
        new CliWriteError({ destination: "stdout", cause }),
      ),
      false,
    );
  }
  assert.equal(isSilentStdoutBrokenPipe(epipe), false);
});

void test(
  "runExampleCli returns 0 on stdout EPIPE while stopping pulls and cleaning up readLogs",
  { timeout: 5000 },
  async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

    for (const mode of ["text", "structured"] as const) {
      let pulled = 0;
      let cleaned = false;
      const stdout = createWritable({
        onWrite(_chunk, index, callback) {
          const failAt = mode === "structured" ? 2 : 1;
          callback(index === failAt ? epipe : null);
        },
      });
      const stderr = createWritable();

      const exitCode = await runExampleCli({
        argv:
          mode === "structured" ? ["logs", "--output", "structured"] : ["logs"],
        stdout: stdout.stream,
        stderr: stderr.stream,
        async *readLogs() {
          try {
            pulled += 1;
            yield { message: "first" };
            pulled += 1;
            yield { message: "second" };
          } finally {
            cleaned = true;
          }
        },
      });

      assert.equal(exitCode, 0);
      assert.equal(pulled, 1);
      assert.equal(cleaned, true);
      assert.deepEqual(stderr.chunks, []);
      assert.equal(
        stdout.chunks.some((chunk) => chunk.includes("streamSuccess")),
        false,
      );
    }

    const atomicStdout = createWritable({
      onWrite(_chunk, _index, callback) {
        callback(epipe);
      },
    });
    const atomicStderr = createWritable();
    const atomicExitCode = await runExampleCli({
      argv: ["get", "alice"],
      stdout: atomicStdout.stream,
      stderr: atomicStderr.stream,
      readLogs: emptyLogs,
    });
    assert.equal(atomicExitCode, 0);
    assert.deepEqual(atomicStderr.chunks, []);
  },
);

void test(
  "runExampleCli awaits pending writes on normal completion and failure paths",
  { timeout: 5000 },
  async () => {
    let settled = false;
    let completeStdout: ((error?: Error | null) => void) | undefined;
    const delayedStdout = createWritable({
      onWrite(_chunk, _index, callback) {
        completeStdout = callback;
      },
    });
    const stderr = createWritable();
    const running = runExampleCli({
      argv: ["logs", "--output", "structured"],
      stdout: delayedStdout.stream,
      stderr: stderr.stream,
      async *readLogs() {
        yield { message: "started" };
      },
    }).then((code) => {
      settled = true;
      return code;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    // Drain header, record, and streamSuccess writes as Node's Writable schedules each callback.
    while (!settled) {
      completeStdout?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    assert.equal(await running, 0);
    assert.match(delayedStdout.chunks.at(-1) ?? "", /"kind":"streamSuccess"/);
    assert.deepEqual(stderr.chunks, []);

    const failureStdout = createWritable();
    const failureStderr = createWritable();
    const failureExitCode = await runExampleCli({
      argv: ["get", "bob"],
      stdout: failureStdout.stream,
      stderr: failureStderr.stream,
      readLogs: emptyLogs,
    });
    assert.equal(failureExitCode, 1);
    assert.deepEqual(failureStdout.chunks, []);
    assert.equal(
      failureStderr.chunks.join(""),
      "User bob not found\n\nCheck the user identifier\n",
    );
  },
);

void test(
  "runExampleCli rethrows stderr EPIPE, non-EPIPE stdout write errors, and handler-thrown EPIPE",
  { timeout: 5000 },
  async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

    for (const argv of [["get", "bob"], ["get"]] as const) {
      const stderr = createWritable({
        onWrite(_chunk, _index, callback) {
          callback(epipe);
        },
      });
      await assert.rejects(
        runExampleCli({
          argv,
          stdout: createWritable().stream,
          stderr: stderr.stream,
          readLogs: emptyLogs,
        }),
        (error) => {
          assert.ok(error instanceof CliWriteError);
          assert.equal(error.destination, "stderr");
          assert.equal(error.cause, epipe);
          assert.equal(isNodeBrokenPipe(error), true);
          return true;
        },
      );
    }

    for (const writeFailure of [
      Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
      Object.assign(new Error("input/output error"), { code: "EIO" }),
      Object.assign(new Error("pipe closed"), { code: "EOF" }),
      new Error("write EPIPE"),
    ]) {
      const stdout = createWritable({
        onWrite(_chunk, _index, callback) {
          callback(writeFailure);
        },
      });
      await assert.rejects(
        runExampleCli({
          argv: ["logs"],
          stdout: stdout.stream,
          stderr: createWritable().stream,
          async *readLogs() {
            yield { message: "first" };
          },
        }),
        (error) => {
          assert.ok(error instanceof CliWriteError);
          assert.equal(error.destination, "stdout");
          assert.equal(error.cause, writeFailure);
          assert.equal(isNodeBrokenPipe(error), false);
          return true;
        },
      );
    }

    const businessPipe = Object.assign(new Error("upstream socket EPIPE"), {
      code: "EPIPE",
    });
    let cleaned = false;
    const stdout = createWritable();
    await assert.rejects(
      runExampleCli({
        argv: ["logs", "--output", "structured"],
        stdout: stdout.stream,
        stderr: createWritable().stream,
        async *readLogs() {
          try {
            yield { message: "first" };
            throw businessPipe;
          } finally {
            cleaned = true;
          }
        },
      }),
      (error) => {
        assert.equal(error, businessPipe);
        assert.equal(error instanceof CliWriteError, false);
        assert.equal(isNodeBrokenPipe(error), true);
        return true;
      },
    );
    assert.equal(cleaned, true);
    assert.equal(
      stdout.chunks.some((chunk) => chunk.includes("streamSuccess")),
      false,
    );
  },
);
