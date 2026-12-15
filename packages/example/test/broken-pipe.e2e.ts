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
