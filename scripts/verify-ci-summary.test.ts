import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import { evaluateCiNeedsSummary, runCiSummary } from "./verify-ci-summary.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

function createTextRecorder(): {
  readonly stream: { write(chunk: string | Uint8Array): boolean };
  readonly read: () => string;
} {
  let text = "";
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        text +=
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    read: () => text,
  };
}

void test("evaluateCiNeedsSummary succeeds only when every required job is present with result success", () => {
  const result = evaluateCiNeedsSummary(
    ["pack", "verify"],
    JSON.stringify({
      pack: { result: "success", outputs: { "artifact-id": "123" } },
      verify: { result: "success", outputs: {} },
    }),
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.results, {
    pack: "success",
    verify: "success",
  });
  assert.match(result.summaryText, /pack: success/);
  assert.match(result.summaryText, /verify: success/);
});

void test("evaluateCiNeedsSummary rejects missing, skipped, cancelled, failed, and unknown job states", () => {
  const cases: readonly {
    readonly name: string;
    readonly required: readonly string[];
    readonly needs: unknown;
    readonly expectedPatterns: readonly RegExp[];
  }[] = [
    {
      name: "failed job",
      required: ["verify-platform", "verify-package"],
      needs: {
        "verify-platform": { result: "failure" },
        "verify-package": { result: "success" },
      },
      expectedPatterns: [/verify-platform: expected "success", got "failure"/],
    },
    {
      name: "skipped job",
      required: ["pack", "verify"],
      needs: {
        pack: { result: "failure" },
        verify: { result: "skipped" },
      },
      expectedPatterns: [
        /pack: expected "success", got "failure"/,
        /verify: expected "success", got "skipped"/,
      ],
    },
    {
      name: "cancelled job",
      required: ["pack", "verify"],
      needs: {
        pack: { result: "success" },
        verify: { result: "cancelled" },
      },
      expectedPatterns: [/verify: expected "success", got "cancelled"/],
    },
    {
      name: "missing job key",
      required: ["pack", "verify"],
      needs: {
        pack: { result: "success" },
      },
      expectedPatterns: [/verify: missing from needs context/],
    },
    {
      name: "unknown status",
      required: ["pack"],
      needs: {
        pack: { result: "neutral" },
      },
      expectedPatterns: [/pack: expected "success", got "neutral"/],
    },
    {
      name: "missing result field",
      required: ["pack"],
      needs: {
        pack: { outputs: {} },
      },
      expectedPatterns: [/pack: missing string result status/],
    },
    {
      name: "non-object job value",
      required: ["pack"],
      needs: {
        pack: "success",
      },
      expectedPatterns: [/pack: entry in needs context must be an object/],
    },
  ];

  for (const testCase of cases) {
    const result = evaluateCiNeedsSummary(
      testCase.required,
      JSON.stringify(testCase.needs),
    );
    assert.equal(result.ok, false, testCase.name);
    assert.ok(result.failures.length > 0, testCase.name);
    for (const pattern of testCase.expectedPatterns) {
      assert.match(result.failures.join("\n"), pattern, testCase.name);
    }
  }
});

void test("evaluateCiNeedsSummary and runCiSummary reject empty required list, malformed JSON, and CLI conflicts", async () => {
  assert.throws(
    () =>
      evaluateCiNeedsSummary(
        [],
        JSON.stringify({ pack: { result: "success" } }),
      ),
    /at least one required job/i,
  );
  assert.throws(
    () =>
      evaluateCiNeedsSummary(
        ["pack", "pack"],
        JSON.stringify({ pack: { result: "success" } }),
      ),
    /duplicate required job/i,
  );
  assert.throws(
    () => evaluateCiNeedsSummary(["pack"], "{not-valid-json"),
    /valid JSON/i,
  );
  assert.throws(
    () => evaluateCiNeedsSummary(["pack"], "[]"),
    /must be a JSON object/i,
  );
  assert.throws(
    () => evaluateCiNeedsSummary(["pack"], "null"),
    /must be a JSON object/i,
  );

  // CLI env var happy path
  const okOut = createTextRecorder();
  const okErr = createTextRecorder();
  const okExit = await runCiSummary({
    args: ["--require", "pack", "--require", "verify"],
    env: {
      CI_SUMMARY_NEEDS_JSON: JSON.stringify({
        pack: { result: "success" },
        verify: { result: "success" },
      }),
    },
    stdout: okOut.stream,
    stderr: okErr.stream,
  });
  assert.equal(okExit, 0);
  assert.match(
    okOut.read(),
    /CI summary passed: 2 required job\(s\) succeeded/,
  );
  assert.equal(okErr.read(), "");

  // CLI failure exit code 1 with diagnostic on stderr
  const failOut = createTextRecorder();
  const failErr = createTextRecorder();
  const failExit = await runCiSummary({
    args: ["--require", "pack", "--require", "verify"],
    env: {
      CI_SUMMARY_NEEDS_JSON: JSON.stringify({
        pack: { result: "success" },
        verify: { result: "skipped" },
      }),
    },
    stdout: failOut.stream,
    stderr: failErr.stream,
  });
  assert.equal(failExit, 1);
  assert.match(failErr.read(), /verify: expected "success", got "skipped"/);

  // CLI conflict between --needs-json and CI_SUMMARY_NEEDS_JSON
  await assert.rejects(
    () =>
      runCiSummary({
        args: ["--require", "pack", "--needs-json", "{}"],
        env: { CI_SUMMARY_NEEDS_JSON: "{}" },
      }),
    /conflicting/i,
  );

  // Real subprocess check with empty required jobs and failed needs
  const missingJobsCli = spawnSync(
    process.execPath,
    ["--conditions=source", "scripts/verify-ci-summary.ts"],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: { ...process.env, CI_SUMMARY_NEEDS_JSON: "{}" },
    },
  );
  assert.equal(missingJobsCli.status, 1);
  assert.match(missingJobsCli.stderr, /at least one --require/i);

  const failedCli = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "scripts/verify-ci-summary.ts",
      "--require",
      "pack",
      "--require",
      "verify",
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CI_SUMMARY_NEEDS_JSON: JSON.stringify({
          pack: { result: "failure" },
          verify: { result: "skipped" },
        }),
      },
    },
  );
  assert.equal(failedCli.status, 1);
  assert.match(failedCli.stderr, /pack: expected "success", got "failure"/);
  assert.match(failedCli.stderr, /verify: expected "success", got "skipped"/);
});

void test("evaluateCiNeedsSummary and runCiSummary validate --require-output non-empty job outputs", async () => {
  const validSummary = evaluateCiNeedsSummary(
    ["pack", "verify"],
    JSON.stringify({
      pack: {
        result: "success",
        outputs: { "pack-dir-artifact-id": "987654321" },
      },
      verify: { result: "success", outputs: {} },
    }),
    {
      requiredOutputs: [{ job: "pack", output: "pack-dir-artifact-id" }],
    },
  );
  assert.equal(validSummary.ok, true);
  assert.deepEqual(validSummary.outputs, {
    "pack.outputs.pack-dir-artifact-id": "987654321",
  });
  assert.match(
    validSummary.summaryText,
    /pack\.outputs\.pack-dir-artifact-id: 987654321/,
  );

  for (const [label, needs] of [
    [
      "missing outputs object",
      { pack: { result: "success" }, verify: { result: "success" } },
    ],
    [
      "empty artifact id",
      {
        pack: { result: "success", outputs: { "pack-dir-artifact-id": "" } },
        verify: { result: "success" },
      },
    ],
    [
      "whitespace artifact id",
      {
        pack: { result: "success", outputs: { "pack-dir-artifact-id": "   " } },
        verify: { result: "success" },
      },
    ],
    [
      "path-like artifact id",
      {
        pack: {
          result: "success",
          outputs: { "pack-dir-artifact-id": "../123" },
        },
        verify: { result: "success" },
      },
    ],
  ] as const) {
    const failed = evaluateCiNeedsSummary(
      ["pack", "verify"],
      JSON.stringify(needs),
      {
        requiredOutputs: [{ job: "pack", output: "pack-dir-artifact-id" }],
      },
    );
    assert.equal(failed.ok, false, label);
    assert.match(
      failed.failures.join("\n"),
      /pack\.outputs\.pack-dir-artifact-id/,
      label,
    );
  }

  assert.throws(
    () =>
      evaluateCiNeedsSummary(
        ["verify"],
        JSON.stringify({ verify: { result: "success" } }),
        {
          requiredOutputs: [{ job: "pack", output: "pack-dir-artifact-id" }],
        },
      ),
    /not listed in required/i,
  );

  const okOut = createTextRecorder();
  const okErr = createTextRecorder();
  const okCode = await runCiSummary({
    args: [
      "--require",
      "pack",
      "--require",
      "verify",
      "--require-output",
      "pack.pack-dir-artifact-id",
    ],
    env: {
      CI_SUMMARY_NEEDS_JSON: JSON.stringify({
        pack: {
          result: "success",
          outputs: { "pack-dir-artifact-id": "987654321" },
        },
        verify: { result: "success", outputs: {} },
      }),
    },
    stdout: okOut.stream,
    stderr: okErr.stream,
  });
  assert.equal(okCode, 0);
  assert.equal(okErr.read(), "");

  const failOut = createTextRecorder();
  const failErr = createTextRecorder();
  const failCode = await runCiSummary({
    args: [
      "--require",
      "pack",
      "--require",
      "verify",
      "--require-output",
      "pack.pack-dir-artifact-id",
    ],
    env: {
      CI_SUMMARY_NEEDS_JSON: JSON.stringify({
        pack: {
          result: "success",
          outputs: { "pack-dir-artifact-id": "" },
        },
        verify: { result: "success", outputs: {} },
      }),
    },
    stdout: failOut.stream,
    stderr: failErr.stream,
  });
  assert.equal(failCode, 1);
  assert.match(failErr.read(), /pack\.outputs\.pack-dir-artifact-id/);
});
