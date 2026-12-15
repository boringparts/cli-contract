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

void test("subprocess lookup preserves ordinary success and rejects an empty identifier in both modes", () => {
  const foundText = invoke("get", "alice");
  assert.equal(foundText.status, 0);
  assert.equal(foundText.stdout, "User profile\nAlice\n");
  assert.equal(foundText.stderr, "");

  const foundStructured = invoke("get", "alice", "--output", "structured");
  assert.equal(foundStructured.status, 0);
  assert.equal(foundStructured.stderr, "");
  assert.deepEqual(JSON.parse(foundStructured.stdout), {
    schemaVersion: "3",
    command: "lookup",
    outputMode: "structured",
    kind: "data",
    variant: "found",
    data: { name: "Alice" },
  });

  for (const argv of [
    ["get", ""],
    ["get", "", "--output", "structured"],
  ] as const) {
    const rejected = invoke(...argv);
    assert.equal(rejected.status, 64);
    assert.equal(rejected.stdout, "");
    const envelope: unknown = JSON.parse(rejected.stderr);
    assert.ok(
      typeof envelope === "object" &&
        envelope !== null &&
        "issues" in envelope &&
        Array.isArray(envelope.issues),
    );
    assert.equal(envelope.issues.length, 1);
    const issue: unknown = envelope.issues[0];
    assert.ok(typeof issue === "object" && issue !== null && "code" in issue);
    assert.equal(issue.code, "inputRejected");
    assert.deepEqual(envelope, {
      schemaVersion: "3",
      command: "lookup",
      kind: "usageFailure",
      issues: envelope.issues,
      usage: "user get [--output <mode>] <id>",
      helpArgv: ["user", "get", "--help"],
    });
  }
});
