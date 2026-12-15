import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import test from "node:test";

import { runPnpmCommand, type RuntimeMetadata } from "./runtime-metadata.ts";
import { evaluateCiNeedsSummary, runCiSummary } from "./verify-ci-summary.ts";
import { verifyPackedRelease } from "./verify-packed-release.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const corePackage = "@boringparts/cli-contract";
const defaultVersion = "0.7.2";
const changesetsActionSha = "ae32849d5ba541f9ae29e40e22a623bc13562f51";

const testRuntimeMetadata: RuntimeMetadata = {
  expectedEnginesNode: ">=24.0.0",
  minimumRuntime: "24.0.0",
  minimumMajor: "24",
  minimumNodeTypes: "~24.0.0",
  workspaceRuntime: "26.14.0",
  workspaceMajor: "26",
  workspaceNodeTypes: "26.0.0",
};

interface RecordedCommand {
  readonly stage: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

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

function extractWorkflowJobSection(
  workflowContent: string,
  jobId: string,
): string {
  const jobsIndex = workflowContent.search(/^jobs:\s*$/m);
  assert.notEqual(jobsIndex, -1, "Workflow must define top-level jobs:");
  const jobsSection = workflowContent.slice(jobsIndex);
  const jobHeaderRegex = new RegExp(`^  ${jobId}:\\s*$`, "m");
  const match = jobHeaderRegex.exec(jobsSection);
  assert.ok(match !== null, `Workflow is missing job ${jobId}`);
  const rest = jobsSection.slice(match.index);
  const nextJobMatch = /\n  [A-Za-z0-9_-]+:\s*\n/.exec(rest.slice(1));
  return nextJobMatch === null ? rest : rest.slice(0, nextJobMatch.index + 1);
}

async function createFixtureWorkspace(
  rootDir: string,
  version = defaultVersion,
): Promise<string> {
  const workspaceDir = resolve(rootDir, "workspace");
  const libDir = resolve(workspaceDir, "packages/lib");
  const distDir = resolve(libDir, "dist");
  await mkdir(distDir, { recursive: true });

  const license = await readFile(resolve(repositoryRoot, "LICENSE"), "utf8");
  await writeFile(resolve(workspaceDir, "LICENSE"), license, "utf8");
  await writeFile(
    resolve(workspaceDir, "pnpm-workspace.yaml"),
    "packages:\n  - 'packages/*'\n",
    "utf8",
  );
  await writeFile(
    resolve(workspaceDir, "package.json"),
    `${JSON.stringify({ name: "cli-contract-fixture", private: true })}\n`,
    "utf8",
  );
  await writeFile(
    resolve(libDir, "package.json"),
    `${JSON.stringify({
      name: corePackage,
      version,
      description: "Catch unhandled CLI outcomes at compile time.",
      keywords: ["cli", "contract", "nodejs", "typescript"],
      homepage: "https://github.com/boringparts/cli-contract",
      bugs: { url: "https://github.com/boringparts/cli-contract/issues" },
      license: "MIT",
      repository: {
        type: "git",
        url: "git+https://github.com/boringparts/cli-contract.git",
      },
      files: ["dist"],
      type: "module",
      sideEffects: false,
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./node": { types: "./dist/node.d.ts", default: "./dist/node.js" },
        "./testing": {
          types: "./dist/testing.d.ts",
          default: "./dist/testing.js",
        },
        "./package.json": {
          types: "./package.json",
          default: "./package.json",
        },
      },
      publishConfig: { access: "public" },
      dependencies: { "@standard-schema/spec": "^1.1.0" },
      engines: { node: ">=24.0.0" },
    })}\n`,
    "utf8",
  );
  await writeFile(
    resolve(libDir, "README.md"),
    [
      "# @boringparts/cli-contract",
      "",
      "- [Repository](https://github.com/boringparts/cli-contract)",
      "- [Example](https://github.com/boringparts/cli-contract/tree/main/packages/example)",
      "",
    ].join("\n"),
    "utf8",
  );

  const sourceTag = encodeURIComponent(`${corePackage}@${version}`);
  const header = `/** Full example: https://github.com/boringparts/cli-contract/tree/${sourceTag}/packages/example */\n`;
  for (const [fileName, content] of [
    ["index.js", `${header}export function defineCli() { return {}; }\n`],
    [
      "index.d.ts",
      `${header}export declare function defineCli(): Record<string, never>;\n`,
    ],
    ["node.js", `${header}export function nodeCliOutput() { return {}; }\n`],
    [
      "node.d.ts",
      `${header}export declare function nodeCliOutput(): Record<string, never>;\n`,
    ],
    [
      "testing.js",
      `${header}export function runCliScenario() { return {}; }\n`,
    ],
    [
      "testing.d.ts",
      `${header}export declare function runCliScenario(): Record<string, never>;\n`,
    ],
  ] as const) {
    await writeFile(resolve(distDir, fileName), content, "utf8");
  }

  return workspaceDir;
}

async function packFixtureTarball(
  workspaceDir: string,
  destinationDir: string,
): Promise<string> {
  await mkdir(destinationDir, { recursive: true });
  runPnpmCommand(
    ["--filter", corePackage, "pack", "--pack-destination", destinationDir],
    workspaceDir,
  );
  const files = await readdir(destinationDir);
  assert.equal(files.length, 1);
  return resolve(destinationDir, files[0]!);
}

async function computeSha256Sri(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

type JobOutcome = "success" | "failure" | "cancelled" | "skipped" | "missing";

async function downloadArtifactFromStore(
  artifactStore: ReadonlyMap<string, string>,
  artifactId: string,
  destinationDir: string,
  stageLabel: string,
): Promise<void> {
  const storedPackDir = artifactStore.get(artifactId);
  if (storedPackDir === undefined) {
    throw new Error(
      `Artifact ${artifactId} not found in artifact store for ${stageLabel}`,
    );
  }
  await cp(storedPackDir, destinationDir, { recursive: true });
}

interface ControlledRehearsalOptions {
  readonly workspaceDir: string;
  readonly tempRoot: string;
  readonly artifactStore: Map<string, string>;
  readonly packedArtifactId: string;
  readonly ref?: string;
  readonly defaultBranch?: string;
  readonly failingPlatforms?: ReadonlySet<string>;
  readonly failPackageCheck?: boolean;
  readonly mutateStoreAfterPack?: (
    store: Map<string, string>,
  ) => void | Promise<void>;
  readonly overrideVerifyOutcome?: JobOutcome;
  readonly onPublish: (artifactId: string) => void;
}

interface ControlledRehearsalResult {
  readonly packResult: JobOutcome;
  readonly verifyResult: JobOutcome;
  readonly published: boolean;
  readonly executedPlatforms: readonly string[];
  readonly failedPlatforms: readonly string[];
  readonly packageCheckExecuted: boolean;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly errors: readonly string[];
}

async function runControlledReleaseRehearsal(
  options: ControlledRehearsalOptions,
): Promise<ControlledRehearsalResult> {
  const ref = options.ref ?? "refs/heads/main";
  const defaultBranch = options.defaultBranch ?? "main";
  const expectedRef = `refs/heads/${defaultBranch}`;
  const recordedCommands: RecordedCommand[] = [];
  const executedPlatforms: string[] = [];
  const failedPlatforms: string[] = [];
  const errors: string[] = [];
  let packageCheckExecuted = false;
  let published = false;

  if (ref !== expectedRef) {
    return {
      packResult: "skipped",
      verifyResult: "skipped",
      published: false,
      executedPlatforms,
      failedPlatforms,
      packageCheckExecuted,
      recordedCommands,
      errors,
    };
  }

  const downloadRoot = await mkdtemp(
    resolve(options.tempRoot, "release-rehearsal-"),
  );

  let packResult: JobOutcome = "failure";
  try {
    if (!/^[0-9]+$/.test(options.packedArtifactId)) {
      throw new Error(
        `Missing or invalid pack-dir-artifact-id: ${JSON.stringify(options.packedArtifactId)}`,
      );
    }
    const packDownloadDir = resolve(downloadRoot, "pack-check");
    await downloadArtifactFromStore(
      options.artifactStore,
      options.packedArtifactId,
      packDownloadDir,
      "pack",
    );
    await verifyPackedRelease({
      args: ["--pack-dir", packDownloadDir, "--plan-only"],
      cwd: options.workspaceDir,
      repositoryRoot: options.workspaceDir,
      tempRoot: options.tempRoot,
      env: {},
      runtimeMetadata: testRuntimeMetadata,
      stdout: createTextRecorder().stream,
      stderr: createTextRecorder().stream,
      runCommand: (command, args, cwd) => {
        recordedCommands.push({ stage: "pack", command, args, cwd });
        return "";
      },
    });
    packResult = "success";
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    packResult = "failure";
  }

  if (packResult === "success" && options.mutateStoreAfterPack !== undefined) {
    await options.mutateStoreAfterPack(options.artifactStore);
  }

  let verifyResult: JobOutcome = "skipped";
  if (packResult === "success" && options.packedArtifactId !== "") {
    if (options.overrideVerifyOutcome !== undefined) {
      verifyResult = options.overrideVerifyOutcome;
    } else {
      const platformIds = [
        "ubuntu-latest",
        "macos-latest",
        "windows-latest",
      ] as const;
      for (const osName of platformIds) {
        executedPlatforms.push(osName);
        try {
          const platformDir = resolve(downloadRoot, `verify-${osName}`);
          await downloadArtifactFromStore(
            options.artifactStore,
            options.packedArtifactId,
            platformDir,
            osName,
          );
          await verifyPackedRelease({
            args: [],
            cwd: options.workspaceDir,
            repositoryRoot: options.workspaceDir,
            tempRoot: options.tempRoot,
            env: {
              CLI_CONTRACT_VERIFY_PACK_DIR: platformDir,
              CLI_CONTRACT_VERIFY_SCOPE: "runtime",
            },
            runtimeMetadata: testRuntimeMetadata,
            stdout: createTextRecorder().stream,
            stderr: createTextRecorder().stream,
            runCommand: (command, args, cwd) => {
              recordedCommands.push({
                stage: `verify-platform:${osName}`,
                command,
                args,
                cwd,
              });
              if (options.failingPlatforms?.has(osName)) {
                throw new Error(`Platform verification failed on ${osName}`);
              }
              return "";
            },
          });
        } catch (error) {
          failedPlatforms.push(osName);
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }

      const verifyPlatformResult: JobOutcome =
        failedPlatforms.length === 0 ? "success" : "failure";

      let verifyPackageResult: JobOutcome = "failure";
      packageCheckExecuted = true;
      try {
        const packageDir = resolve(downloadRoot, "verify-package");
        await downloadArtifactFromStore(
          options.artifactStore,
          options.packedArtifactId,
          packageDir,
          "verify-package",
        );
        await verifyPackedRelease({
          args: ["--pack-dir", packageDir, "--scope", "package"],
          cwd: options.workspaceDir,
          repositoryRoot: options.workspaceDir,
          tempRoot: options.tempRoot,
          env: {},
          runtimeMetadata: testRuntimeMetadata,
          stdout: createTextRecorder().stream,
          stderr: createTextRecorder().stream,
          runCommand: (command, args, cwd) => {
            recordedCommands.push({
              stage: "verify-package",
              command,
              args,
              cwd,
            });
            if (options.failPackageCheck) {
              throw new Error("TypeScript consumer matrix failed");
            }
            return "";
          },
        });
        verifyPackageResult = "success";
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        verifyPackageResult = "failure";
      }

      const reusableSummary = evaluateCiNeedsSummary(
        ["verify-platform", "verify-package"],
        JSON.stringify({
          "verify-platform": { result: verifyPlatformResult },
          "verify-package": { result: verifyPackageResult },
        }),
      );
      verifyResult = reusableSummary.ok ? "success" : "failure";
    }
  }

  const canEnterPublishJob =
    ref === expectedRef &&
    packResult === "success" &&
    verifyResult === "success" &&
    options.packedArtifactId !== "";

  if (canEnterPublishJob) {
    const needsPayload: Record<string, unknown> = {
      pack: {
        result: packResult,
        outputs: { "pack-dir-artifact-id": options.packedArtifactId },
      },
    };
    if (verifyResult !== "missing") {
      needsPayload.verify = { result: verifyResult, outputs: {} };
    }
    const publishGateCode = await runCiSummary({
      args: [
        "--require",
        "pack",
        "--require",
        "verify",
        "--require-output",
        "pack.pack-dir-artifact-id",
      ],
      env: { CI_SUMMARY_NEEDS_JSON: JSON.stringify(needsPayload) },
      stdout: createTextRecorder().stream,
      stderr: createTextRecorder().stream,
    });
    if (publishGateCode === 0) {
      published = true;
      options.onPublish(options.packedArtifactId);
    }
  }

  return {
    packResult,
    verifyResult,
    published,
    executedPlatforms,
    failedPlatforms,
    packageCheckExecuted,
    recordedCommands,
    errors,
  };
}

void test("release.yml delegates verification to verify-artifact.yml with isolated permissions and original artifact handoff", async () => {
  const releaseWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/release.yml"),
    "utf8",
  );
  const verifyWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/verify-artifact.yml"),
    "utf8",
  );

  // Every third-party action reference must be SHA-pinned.
  const actionRefs = [...releaseWorkflow.matchAll(/uses:\s*([^\s#]+)/g)].map(
    (match) => match[1]!,
  );
  assert.ok(actionRefs.length > 0);
  for (const ref of actionRefs) {
    if (ref.startsWith("./")) continue;
    assert.match(ref, /@[0-9a-f]{40}$/, `Unpinned action ref: ${ref}`);
  }

  // Top-level triggers, empty permissions, and publication concurrency lock.
  const jobsHeaderIndex = releaseWorkflow.search(/^jobs:\s*$/m);
  assert.notEqual(jobsHeaderIndex, -1);
  const topLevel = releaseWorkflow.slice(0, jobsHeaderIndex);
  assert.match(topLevel, /\bon:\s*\n\s+workflow_dispatch:/);
  assert.match(topLevel, /^permissions:\s*\{\}/m);
  assert.match(
    topLevel,
    /^concurrency:\s*\n\s+group:\s*npm-publication-\$\{\{\s*github\.repository\s*\}\}\s*\n\s+cancel-in-progress:\s*false\s*\n\s+queue:\s*max/m,
  );

  // Never trigger daily pnpm pack or duplicate check/check:heavy inside release.yml.
  assert.doesNotMatch(releaseWorkflow, /pnpm\s+run\s+check\b/);
  assert.doesNotMatch(releaseWorkflow, /check:heavy/);
  assert.doesNotMatch(releaseWorkflow, /pnpm\s+(?:--filter\s+\S+\s+)?pack\b/);
  assert.doesNotMatch(releaseWorkflow, /scripts\/pack-candidate\.ts/);

  // pack job: default-branch guard, read-only permissions, no npm environment, single Changesets pack, ID + plan validation.
  const packJob = extractWorkflowJobSection(releaseWorkflow, "pack");
  assert.match(
    packJob,
    /if:\s*github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/,
  );
  assert.match(packJob, /runs-on:\s*ubuntu-latest\b/);
  assert.match(
    packJob,
    /permissions:\s*\n\s+actions:\s*read\s*\n\s+contents:\s*read\b/,
  );
  assert.doesNotMatch(packJob, /:\s*write\b/i);
  assert.doesNotMatch(packJob, /\bid-token\b/i);
  assert.doesNotMatch(packJob, /\benvironment:\s*npm\b/i);
  assert.doesNotMatch(packJob, /changesets\/action\/publish/i);
  assert.match(
    packJob,
    /outputs:\s*\n\s+pack-dir-artifact-id:\s*\$\{\{\s*steps\.pack\.outputs\.pack-dir-artifact-id\s*\}\}/,
  );
  assert.match(packJob, /run:\s*pnpm exec turbo run build\b/);
  assert.match(
    packJob,
    new RegExp(`uses:\\s*changesets/action/pack@${changesetsActionSha}`),
  );
  assert.match(packJob, /\^\[0-9\]\+\$/);
  assert.match(
    packJob,
    /gh api "repos\/\$GITHUB_REPOSITORY\/actions\/artifacts\/\$ARTIFACT_ID"/,
  );
  assert.match(packJob, /actions\/download-artifact@[0-9a-f]{40}/);
  assert.match(
    packJob,
    /scripts\/verify-packed-release\.ts[\s\S]*--pack-dir[\s\S]*--plan-only/,
  );
  assert.doesNotMatch(packJob, /--scope\s+(?:all|package|runtime)\b/);

  // verify job: reuses verify-artifact.yml with pack-dir and read-only permissions, no npm environment or write access.
  const verifyJob = extractWorkflowJobSection(releaseWorkflow, "verify");
  assert.match(verifyJob, /needs:\s*pack\b/);
  assert.match(
    verifyJob,
    /if:\s*\$\{\{\s*github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)\s*&&\s*needs\.pack\.result == 'success'\s*&&\s*needs\.pack\.outputs\.pack-dir-artifact-id != ''\s*\}\}/,
  );
  assert.match(
    verifyJob,
    /permissions:\s*\n\s+actions:\s*read\s*\n\s+contents:\s*read\b/,
  );
  assert.doesNotMatch(verifyJob, /:\s*write\b/i);
  assert.doesNotMatch(verifyJob, /\bid-token\b/i);
  assert.doesNotMatch(verifyJob, /\benvironment:\s*npm\b/i);
  assert.doesNotMatch(verifyJob, /changesets\/action\/publish/i);
  assert.match(
    verifyJob,
    /uses:\s*\.\/\.github\/workflows\/verify-artifact\.yml\b/,
  );
  assert.match(verifyJob, /artifact-source:\s*pack-dir\b/);
  assert.match(
    verifyJob,
    /artifact-id:\s*\$\{\{\s*needs\.pack\.outputs\.pack-dir-artifact-id\s*\}\}/,
  );
  assert.match(verifyWorkflow, /inputs\.artifact-source == 'pack-dir'/);
  assert.match(verifyWorkflow, /CLI_CONTRACT_VERIFY_PACK_DIR:/);
  assert.match(verifyWorkflow, /--pack-dir.*--scope package/s);

  // publish job: strict upstream success guard, npm environment, write + OIDC permissions, summary guard, original artifact ID handoff.
  const publishJob = extractWorkflowJobSection(releaseWorkflow, "publish");
  assert.match(publishJob, /needs:\s*\[pack,\s*verify\]/);
  assert.match(
    publishJob,
    /if:\s*\$\{\{\s*github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)\s*&&\s*!failure\(\)\s*&&\s*!cancelled\(\)\s*&&\s*needs\.pack\.result == 'success'\s*&&\s*needs\.verify\.result == 'success'\s*&&\s*needs\.pack\.outputs\.pack-dir-artifact-id != ''\s*\}\}/,
  );
  assert.match(publishJob, /runs-on:\s*ubuntu-latest\b/);
  assert.match(publishJob, /environment:\s*npm\b/);
  assert.match(
    publishJob,
    /permissions:\s*\n\s+contents:\s*write\s*\n\s+id-token:\s*write\b/,
  );
  assert.match(
    publishJob,
    /scripts\/verify-ci-summary\.ts[\s\S]*--require\s+pack[\s\S]*--require\s+verify[\s\S]*--require-output\s+pack\.pack-dir-artifact-id/,
  );
  assert.match(
    publishJob,
    /run:\s*pnpm install --frozen-lockfile --ignore-scripts\b/,
  );
  assert.match(
    publishJob,
    new RegExp(`uses:\\s*changesets/action/publish@${changesetsActionSha}`),
  );
  assert.match(publishJob, /PNPM_CONFIG_PUBLISH_WAIT_TIMEOUT:\s*"1200000"/);
  assert.match(
    publishJob,
    /pack-dir-artifact-id:\s*\$\{\{\s*needs\.pack\.outputs\.pack-dir-artifact-id\s*\}\}/,
  );
});

void test("controlled release pipeline hands off the exact pack-dir-artifact-id after 3-OS verification and blocks all failure/skip/cancel cases without re-packing", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "release-workflow-rehearsal-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const builtTarball = await packFixtureTarball(
    workspaceDir,
    resolve(scratchRoot, "built"),
  );
  const sri = await computeSha256Sri(builtTarball);
  const tarballFilename = basename(builtTarball);

  const validPackDir = resolve(scratchRoot, "pack-dir-valid");
  await mkdir(resolve(validPackDir, "packages"), { recursive: true });
  await cp(builtTarball, resolve(validPackDir, "packages", tarballFilename));
  await writeFile(
    resolve(validPackDir, "publish-plan.json"),
    `${JSON.stringify({
      version: 1,
      plan: [
        [
          {
            kind: "publish",
            name: corePackage,
            version: defaultVersion,
            tarball: {
              path: `packages/${tarballFilename}`,
              integrity: sri,
            },
          },
        ],
      ],
    })}\n`,
    "utf8",
  );

  const emptyPlanDir = resolve(scratchRoot, "pack-dir-empty");
  await mkdir(resolve(emptyPlanDir, "packages"), { recursive: true });
  await writeFile(
    resolve(emptyPlanDir, "publish-plan.json"),
    `${JSON.stringify({ version: 1, plan: [] })}\n`,
    "utf8",
  );

  const tamperedIntegrityDir = resolve(scratchRoot, "pack-dir-bad-sha");
  await cp(validPackDir, tamperedIntegrityDir, { recursive: true });
  await writeFile(
    resolve(tamperedIntegrityDir, "publish-plan.json"),
    `${JSON.stringify({
      version: 1,
      plan: [
        [
          {
            kind: "publish",
            name: corePackage,
            version: defaultVersion,
            tarball: {
              path: `packages/${tarballFilename}`,
              integrity: `sha256-${"A".repeat(43)}=`,
            },
          },
        ],
      ],
    })}\n`,
    "utf8",
  );

  const missingTarballDir = resolve(scratchRoot, "pack-dir-missing-tgz");
  await cp(validPackDir, missingTarballDir, { recursive: true });
  await rm(resolve(missingTarballDir, "packages", tarballFilename));

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const artifactStore = new Map<string, string>([
    ["987654321", validPackDir],
    ["111111111", emptyPlanDir],
    ["222222222", tamperedIntegrityDir],
    ["333333333", missingTarballDir],
  ]);

  // 1. Happy path: pack -> 3-OS runtime + Linux package check -> summary -> publish stub receives exact ID.
  const publishedIds: string[] = [];
  const happy = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore,
    packedArtifactId: "987654321",
    onPublish: (artifactId) => {
      publishedIds.push(artifactId);
    },
  });
  assert.equal(happy.packResult, "success");
  assert.equal(happy.verifyResult, "success");
  assert.equal(happy.published, true);
  assert.deepEqual(publishedIds, ["987654321"]);
  assert.deepEqual(happy.executedPlatforms, [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
  ]);
  assert.deepEqual(happy.failedPlatforms, []);
  assert.equal(happy.packageCheckExecuted, true);
  assert.equal(
    happy.recordedCommands.some(
      (entry) =>
        entry.args.includes("pack") || entry.args.includes("changeset"),
    ),
    false,
  );
  // Expect 1 consumer:types (verify-package) + 3 * 2 release:verify (3 OSes x 2 Node baselines).
  assert.equal(happy.recordedCommands.length, 7);

  // 2. Empty publish plan stops at pack; verify is skipped; publish never runs.
  const emptyPublishCalls: string[] = [];
  const emptyRun = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore,
    packedArtifactId: "111111111",
    onPublish: (artifactId) => {
      emptyPublishCalls.push(artifactId);
    },
  });
  assert.equal(emptyRun.packResult, "failure");
  assert.equal(emptyRun.verifyResult, "skipped");
  assert.equal(emptyRun.published, false);
  assert.deepEqual(emptyPublishCalls, []);
  assert.equal(emptyRun.recordedCommands.length, 0);

  // 3. Missing or empty pack-dir-artifact-id stops immediately; publish never runs.
  for (const missingId of ["", "   ", "999999999"]) {
    const missingIdCalls: string[] = [];
    const missingIdRun = await runControlledReleaseRehearsal({
      workspaceDir,
      tempRoot,
      artifactStore,
      packedArtifactId: missingId,
      onPublish: (artifactId) => {
        missingIdCalls.push(artifactId);
      },
    });
    assert.equal(missingIdRun.packResult, "failure");
    assert.equal(missingIdRun.verifyResult, "skipped");
    assert.equal(missingIdRun.published, false);
    assert.deepEqual(missingIdCalls, []);
    assert.equal(missingIdRun.recordedCommands.length, 0);
  }

  // 4. Tampered integrity or missing tarball fails immediately; publish never runs; no re-pack.
  for (const badId of ["222222222", "333333333"]) {
    const badArtifactCalls: string[] = [];
    const badRun = await runControlledReleaseRehearsal({
      workspaceDir,
      tempRoot,
      artifactStore,
      packedArtifactId: badId,
      onPublish: (artifactId) => {
        badArtifactCalls.push(artifactId);
      },
    });
    assert.equal(badRun.packResult, "failure");
    assert.equal(badRun.verifyResult, "skipped");
    assert.equal(badRun.published, false);
    assert.deepEqual(badArtifactCalls, []);
    assert.equal(badRun.recordedCommands.length, 0);
  }

  // 4b. Artifact tampered after pack is independently rejected across verify jobs and blocks publish without re-packing.
  const postPackTamperCalls: string[] = [];
  const postPackTamperStore = new Map(artifactStore);
  const postPackTamperRun = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore: postPackTamperStore,
    packedArtifactId: "987654321",
    mutateStoreAfterPack: (store) => {
      store.set("987654321", tamperedIntegrityDir);
    },
    onPublish: (artifactId) => {
      postPackTamperCalls.push(artifactId);
    },
  });
  assert.equal(postPackTamperRun.packResult, "success");
  assert.equal(postPackTamperRun.verifyResult, "failure");
  assert.deepEqual(postPackTamperRun.failedPlatforms, [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
  ]);
  assert.equal(postPackTamperRun.published, false);
  assert.deepEqual(postPackTamperCalls, []);
  assert.equal(postPackTamperRun.recordedCommands.length, 0);

  // 5. Single platform failure (windows-latest) still collects ubuntu/macos results and blocks publish.
  const platformFailCalls: string[] = [];
  const platformFailRun = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore,
    packedArtifactId: "987654321",
    failingPlatforms: new Set(["windows-latest"]),
    onPublish: (artifactId) => {
      platformFailCalls.push(artifactId);
    },
  });
  assert.equal(platformFailRun.packResult, "success");
  assert.equal(platformFailRun.verifyResult, "failure");
  assert.deepEqual(platformFailRun.executedPlatforms, [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
  ]);
  assert.deepEqual(platformFailRun.failedPlatforms, ["windows-latest"]);
  assert.equal(platformFailRun.packageCheckExecuted, true);
  assert.equal(platformFailRun.published, false);
  assert.deepEqual(platformFailCalls, []);
  assert.equal(
    platformFailRun.recordedCommands.some((entry) =>
      entry.args.includes("pack"),
    ),
    false,
  );

  // 6. Package archive / TS matrix failure blocks publish.
  const pkgFailCalls: string[] = [];
  const pkgFailRun = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore,
    packedArtifactId: "987654321",
    failPackageCheck: true,
    onPublish: (artifactId) => {
      pkgFailCalls.push(artifactId);
    },
  });
  assert.equal(pkgFailRun.packResult, "success");
  assert.equal(pkgFailRun.verifyResult, "failure");
  assert.equal(pkgFailRun.published, false);
  assert.deepEqual(pkgFailCalls, []);

  // 7. Skipped, cancelled, or missing verify state blocks publish.
  for (const overrideVerifyOutcome of [
    "skipped",
    "cancelled",
    "missing",
  ] as const) {
    const blockedCalls: string[] = [];
    const blockedRun = await runControlledReleaseRehearsal({
      workspaceDir,
      tempRoot,
      artifactStore,
      packedArtifactId: "987654321",
      overrideVerifyOutcome,
      onPublish: (artifactId) => {
        blockedCalls.push(artifactId);
      },
    });
    assert.equal(blockedRun.published, false, overrideVerifyOutcome);
    assert.deepEqual(blockedCalls, [], overrideVerifyOutcome);
  }

  // 8. Non-default branch never packs or publishes.
  const nonDefaultCalls: string[] = [];
  const nonDefaultRun = await runControlledReleaseRehearsal({
    workspaceDir,
    tempRoot,
    artifactStore,
    packedArtifactId: "987654321",
    ref: "refs/heads/feature",
    onPublish: (artifactId) => {
      nonDefaultCalls.push(artifactId);
    },
  });
  assert.equal(nonDefaultRun.packResult, "skipped");
  assert.equal(nonDefaultRun.published, false);
  assert.deepEqual(nonDefaultCalls, []);
});

void test("real verify-packed-release CLI rejects empty publish-plan pack-dir with --plan-only without re-packing", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "release-workflow-cli-plan-only-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const emptyDir = resolve(scratchRoot, "empty-pack-dir");
  await mkdir(resolve(emptyDir, "packages"), { recursive: true });
  await writeFile(
    resolve(emptyDir, "publish-plan.json"),
    `${JSON.stringify({ version: 1, plan: [] })}\n`,
    "utf8",
  );

  const cliResult = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "scripts/verify-packed-release.ts",
      "--pack-dir",
      emptyDir,
      "--plan-only",
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  );
  assert.equal(cliResult.status, 1);
  assert.match(cliResult.stderr, /no consumable Changesets publish plan/i);
  assert.doesNotMatch(cliResult.stdout, /pnpm pack/i);
});
