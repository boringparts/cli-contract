import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const exampleEntry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const exampleEntryUrl = pathToFileURL(exampleEntry).href;

for (const mode of ["text", "structured"] as const) {
  void test(
    `logs exits cleanly with code 0 when stdout closes after the first ${mode} record`,
    { timeout: 5000 },
    async (t) => {
      const child = spawn(
        process.execPath,
        [
          exampleEntry,
          "logs",
          ...(mode === "structured" ? ["--output", "structured"] : []),
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      t.after(() => {
        child.stdin.destroy();
        child.kill();
      });
      child.stdin.on("error", () => {});

      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });

      const lines = createInterface({ input: child.stdout });
      t.after(() => lines.close());
      const records = lines[Symbol.asyncIterator]();
      const finished = once(child, "close");

      child.stdin.write("first\n");
      if (mode === "structured") {
        const header = await records.next();
        assert.ok(!header.done);
        assert.deepEqual(JSON.parse(header.value), {
          schemaVersion: "3",
          command: "logs",
          outputMode: "structured",
          kind: "stream",
        });
        const first = await records.next();
        assert.ok(!first.done);
        assert.deepEqual(JSON.parse(first.value), {
          kind: "record",
          variant: "entry",
          data: { message: "first" },
        });
      } else {
        const first = await records.next();
        assert.ok(!first.done);
        assert.equal(first.value, "first");
      }
      assert.equal(child.exitCode, null);

      lines.close();
      child.stdout.destroy();
      await once(child.stdout, "close");

      // Keep stdin open briefly while writing another line so a hanging readline handle would stall exit.
      child.stdin.write("second\n");
      assert.deepEqual(await finished, [0, null]);
      assert.equal(stderr, "");
    },
  );
}

void test(
  "logs delivers records before stdin ends and emits streamSuccess after normal completion",
  { timeout: 5000 },
  async (t) => {
    const child = spawn(
      process.execPath,
      [exampleEntry, "logs", "--output", "structured"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    t.after(() => {
      child.stdin.destroy();
      child.kill();
    });

    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const lines = createInterface({ input: child.stdout });
    t.after(() => lines.close());
    const records = lines[Symbol.asyncIterator]();
    const finished = once(child, "close");

    child.stdin.write("started\n");
    const header = await records.next();
    assert.ok(!header.done);
    assert.deepEqual(JSON.parse(header.value), {
      schemaVersion: "3",
      command: "logs",
      outputMode: "structured",
      kind: "stream",
    });

    const first = await records.next();
    assert.ok(!first.done);
    assert.deepEqual(JSON.parse(first.value), {
      kind: "record",
      variant: "entry",
      data: { message: "started" },
    });
    assert.equal(child.exitCode, null);

    child.stdin.write("ready\n");
    const second = await records.next();
    assert.ok(!second.done);
    assert.deepEqual(JSON.parse(second.value), {
      kind: "record",
      variant: "entry",
      data: { message: "ready" },
    });
    assert.equal(child.exitCode, null);

    child.stdin.end();
    const terminal = await records.next();
    assert.ok(!terminal.done);
    assert.deepEqual(JSON.parse(terminal.value), { kind: "streamSuccess" });
    assert.equal((await records.next()).done, true);
    assert.deepEqual(await finished, [0, null]);
    assert.equal(stderr, "");
  },
);

void test(
  "stderr broken pipe exits non-zero instead of returning 0 or normal usageFailure exit code",
  { timeout: 5000 },
  async (t) => {
    const childScript = [
      'import { createInterface } from "node:readline";',
      "const { runExampleCli } = await import(process.argv[1]);",
      "const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'process.stdout.write("READY\\n");',
      "for await (const line of lines) {",
      '  if (line === "go") {',
      "    lines.close();",
      "    break;",
      "  }",
      "}",
      "process.exitCode = await runExampleCli({",
      '  argv: ["get"],',
      "  stdout: process.stdout,",
      "  stderr: process.stderr,",
      "  async *readLogs() {},",
      "});",
    ].join("\n");

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", childScript, exampleEntryUrl],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    t.after(() => {
      child.stdin.destroy();
      child.kill();
    });

    const stdoutLines = createInterface({ input: child.stdout });
    t.after(() => stdoutLines.close());
    const stdoutIt = stdoutLines[Symbol.asyncIterator]();
    const finished = once(child, "close");

    const ready = await stdoutIt.next();
    assert.equal(ready.done, false);
    assert.equal(ready.value, "READY");

    child.stderr.destroy();
    await once(child.stderr, "close");

    child.stdin.end("go\n");
    const [code, signal] = await finished;
    assert.equal(signal, null);
    assert.equal(code, 1);
  },
);

void test(
  "non-EPIPE stdout write error and handler-thrown EPIPE exit non-zero with error output",
  { timeout: 5000 },
  async (t) => {
    const childScript = [
      'import { Writable } from "node:stream";',
      "const { runExampleCli } = await import(process.argv[1]);",
      "const scenario = process.argv[2];",
      'if (scenario === "enospc") {',
      "  const stdout = new Writable({",
      "    write(_chunk, _encoding, callback) {",
      '      callback(Object.assign(new Error("no space"), { code: "ENOSPC" }));',
      "    },",
      "  });",
      "  process.exitCode = await runExampleCli({",
      '    argv: ["logs"],',
      "    stdout,",
      "    stderr: process.stderr,",
      '    async *readLogs() { yield { message: "first" }; },',
      "  });",
      "} else {",
      "  process.exitCode = await runExampleCli({",
      '    argv: ["logs"],',
      "    stdout: process.stdout,",
      "    stderr: process.stderr,",
      "    async *readLogs() {",
      '      throw Object.assign(new Error("upstream EPIPE"), { code: "EPIPE" });',
      "    },",
      "  });",
      "}",
    ].join("\n");

    for (const [scenario, expectedMatch] of [
      ["enospc", /ENOSPC|no space/],
      ["handler-epipe", /upstream EPIPE/],
    ] as const) {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childScript, exampleEntryUrl, scenario],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      t.after(() => {
        child.kill();
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const [code, signal] = await once(child, "close");
      assert.equal(signal, null);
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.match(stderr, expectedMatch);
    }
  },
);
