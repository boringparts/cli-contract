import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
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

void test("CI workflows enforce shared artifact flow, minimal permissions, fail-fast false, no repack fallback, and Root Check summary", async () => {
  const checkWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/check.yml"),
    "utf8",
  );
  const verifyWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/verify-artifact.yml"),
    "utf8",
  );

  // Every third-party action reference must be pinned to a 40-char commit SHA.
  for (const [label, content] of [
    ["check.yml", checkWorkflow],
    ["verify-artifact.yml", verifyWorkflow],
  ] as const) {
    const actionRefs = [...content.matchAll(/uses:\s*([^\s#]+)/g)].map(
      (match) => match[1]!,
    );
    assert.ok(actionRefs.length > 0, `${label} must reference actions`);
    for (const ref of actionRefs) {
      if (ref.startsWith("./")) continue;
      assert.match(
        ref,
        /@[0-9a-f]{40}$/,
        `${label} action reference is not SHA-pinned: ${ref}`,
      );
    }

    // Minimal read-only permissions: actions: read + contents: read, no write scopes, no id-token, no publish environment.
    assert.match(
      content,
      /^permissions:\s*\n\s+actions:\s*read\s*\n\s+contents:\s*read\b/m,
      label,
    );
    assert.doesNotMatch(content, /:\s*write\b/i, label);
    assert.doesNotMatch(content, /\bid-token\b/i, label);
    assert.doesNotMatch(content, /\benvironment:\s*npm\b/i, label);
    assert.doesNotMatch(content, /changesets\/action\/publish/i, label);
  }

  // check.yml triggers, single pack job, reusable verify call, and Root Check always() summary.
  assert.match(checkWorkflow, /\bpull_request:/);
  assert.match(checkWorkflow, /\bpush:\s*\n\s+branches:\s*\n\s+-\s*main\b/);
  assert.match(checkWorkflow, /scripts\/pack-candidate\.ts/);
  assert.match(checkWorkflow, /actions\/upload-artifact@[0-9a-f]{40}/);
  assert.match(checkWorkflow, /if-no-files-found:\s*error/);
  assert.match(
    checkWorkflow,
    /verify:[\s\S]*permissions:\s*\n\s+actions:\s*read\s*\n\s+contents:\s*read\s*\n\s+uses:\s*\.\/\.github\/workflows\/verify-artifact\.yml/,
  );
  assert.match(checkWorkflow, /artifact-source:\s*tarball/);
  assert.match(
    checkWorkflow,
    /artifact-id:\s*\$\{\{\s*needs\.pack\.outputs\.artifact-id\s*\}\}/,
  );
  assert.match(checkWorkflow, /name:\s*Root Check\b/);
  assert.match(checkWorkflow, /needs:\s*\[pack,\s*verify\]/);
  assert.match(checkWorkflow, /if:\s*always\(\)/);
  assert.match(
    checkWorkflow,
    /scripts\/verify-ci-summary\.ts\s+--require\s+pack\s+--require\s+verify/,
  );
  assert.doesNotMatch(checkWorkflow, /pnpm\s+pack\b/);

  // verify-artifact.yml inputs, 3-OS fail-fast: false matrix, single Linux package job, and summary.
  assert.match(verifyWorkflow, /\bworkflow_call:/);
  for (const inputName of [
    "artifact-source",
    "artifact-id",
    "tarball-name",
    "tarball-sha256",
  ]) {
    assert.match(verifyWorkflow, new RegExp(`\\b${inputName}:`));
  }
  assert.match(verifyWorkflow, /fail-fast:\s*false/);
  assert.match(
    verifyWorkflow,
    /os:\s*\[ubuntu-latest,\s*macos-latest,\s*windows-latest\]/,
  );
  assert.match(verifyWorkflow, /core\.autocrlf\s+false/);
  assert.match(verifyWorkflow, /PowerShell-7\.6\.\d+-win-x64\.zip/);
  assert.match(verifyWorkflow, /GITHUB_PATH/);
  assert.match(verifyWorkflow, /probePlatformRequiredShells/);
  const downloadTokenMatches = verifyWorkflow.match(
    /uses:\s*actions\/download-artifact@[0-9a-f]{40}[\s\S]*?with:\s*\n\s+github-token:\s*\$\{\{\s*github\.token\s*\}\}\s*\n\s+artifact-ids:\s*\$\{\{\s*inputs\.artifact-id\s*\}\}/g,
  );
  assert.equal(downloadTokenMatches?.length, 2);
  assert.match(
    verifyWorkflow,
    /node --conditions=source scripts\/task-gates\.ts check\b/,
  );
  assert.match(verifyWorkflow, /CLI_CONTRACT_VERIFY_SCOPE:\s*runtime\b/);
  assert.match(
    verifyWorkflow,
    /node --conditions=source scripts\/task-gates\.ts check:heavy\b/,
  );

  // Linux-only static archive and TS 6/7 package matrix (exactly once, not matrixed across OSes).
  const verifyPackageMatches = verifyWorkflow.match(/--scope\s+package\b/g);
  assert.equal(verifyPackageMatches?.length, 2); // one for tarball, one for pack-dir inside single ubuntu-latest job
  assert.match(
    verifyWorkflow,
    /verify-package:[\s\S]*runs-on:\s*ubuntu-latest\b/,
  );
  assert.match(
    verifyWorkflow,
    /needs:\s*\[verify-platform,\s*verify-package\]/,
  );
  assert.match(
    verifyWorkflow,
    /scripts\/verify-ci-summary\.ts\s+--require\s+verify-platform\s+--require\s+verify-package/,
  );

  // Neither platform verification nor package verification may ever re-pack locally.
  assert.doesNotMatch(verifyWorkflow, /pnpm\s+(?:--filter\s+\S+\s+)?pack\b/);
  assert.doesNotMatch(verifyWorkflow, /scripts\/pack-candidate\.ts/);
});
