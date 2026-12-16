import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function invoke(...argv: string[]) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../dist/main.js", import.meta.url)), ...argv],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

void test("subprocess lookup escapes control characters in text stderr while preserving raw structured data.id", () => {
  for (const [id, escaped] of [
    ["bob\nalice", "bob\\nalice"],
    ["bob\ralice", "bob\\ralice"],
    ["bob\r\nalice", "bob\\r\\nalice"],
    ["bob\t\x1b[31m\\alice", "bob\\t\\x1b[31m\\\\alice"],
    ["张伟 👩‍💻", "张伟 👩‍💻"],
  ] as const) {
    const textResult = invoke("get", id);
    assert.equal(textResult.status, 1);
    assert.equal(textResult.stdout, "");
    assert.equal(
      textResult.stderr,
      `User ${escaped} not found\n\nCheck the user identifier\n`,
    );

    const structuredResult = invoke("get", id, "--output", "structured");
    assert.equal(structuredResult.status, 1);
    assert.equal(structuredResult.stdout, "");
    assert.deepEqual(JSON.parse(structuredResult.stderr), {
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "failure",
      variant: "notFound",
      data: { id },
    });
  }
});
