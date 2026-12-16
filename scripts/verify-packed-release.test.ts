import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { basename, relative, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  buildIsolatedEnv,
  installIsolatedDependencies,
  isPathWithinDirectory,
  pathDirectories,
  prepareCommandSpawn,
  resolvePnpmCommand,
  resolveTscCommand,
  runPnpmCommand,
  type RuntimeMetadata,
} from "./runtime-metadata.ts";
import {
  parseTarArchive,
  readTarArchive,
  verifyPackedRelease,
} from "./verify-packed-release.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const corePackage = "@boringparts/cli-contract";
const defaultVersion = "0.7.2";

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

function runRealCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  if (command === "pnpm") {
    return runPnpmCommand(args, cwd);
  }
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status ?? "unknown"})\n${result.stderr}\n${result.stdout}`,
    );
  }
  return result.stdout;
}

function createValidPackageManifest(
  version = defaultVersion,
): Readonly<Record<string, unknown>> {
  return {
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
  };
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
    `${JSON.stringify(createValidPackageManifest(version))}\n`,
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
  await writeFile(
    resolve(distDir, "index.js"),
    `${header}export function defineCli() { return {}; }\n`,
    "utf8",
  );
  await writeFile(
    resolve(distDir, "index.d.ts"),
    `${header}export declare function defineCli(): Record<string, never>;\n`,
    "utf8",
  );
  await writeFile(
    resolve(distDir, "node.js"),
    `${header}export function nodeCliOutput() { return {}; }\n`,
    "utf8",
  );
  await writeFile(
    resolve(distDir, "node.d.ts"),
    `${header}export declare function nodeCliOutput(): Record<string, never>;\n`,
    "utf8",
  );
  await writeFile(
    resolve(distDir, "testing.js"),
    `${header}export function runCliScenario() { return {}; }\n`,
    "utf8",
  );
  await writeFile(
    resolve(distDir, "testing.d.ts"),
    `${header}export declare function runCliScenario(): Record<string, never>;\n`,
    "utf8",
  );

  return workspaceDir;
}

void test("packs once with pnpm pack when no publish plan exists and cleans up temp pack dir", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-test-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const recorded: RecordedCommand[] = [];
  const stdout = createTextRecorder();
  const stderr = createTextRecorder();

  const summary = await verifyPackedRelease({
    args: [],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    runtimeMetadata: testRuntimeMetadata,
    stdout: stdout.stream,
    stderr: stderr.stream,
    runCommand: (command, args, cwd) => {
      recorded.push({ command, args, cwd });
      if (command === "pnpm" && args.includes("pack")) {
        return runRealCommand(command, args, cwd);
      }
      return "";
    },
  });

  assert.equal(summary.package.name, corePackage);
  assert.equal(summary.package.version, defaultVersion);
  assert.deepEqual(summary.package.runtimes, ["24.0.0", "26.14.0"]);

  assert.equal(recorded.length, 4);
  assert.equal(recorded[0]?.command, "pnpm");
  assert.equal(recorded[0]?.args[0], "--filter");
  assert.equal(recorded[0]?.args[1], corePackage);
  assert.equal(recorded[0]?.args[2], "pack");
  assert.equal(recorded[0]?.args[3], "--pack-destination");
  assert.ok(!recorded.some((entry) => entry.args.includes("changeset")));

  const packedTarball = summary.package.tarball;
  assert.ok(packedTarball.startsWith(tempRoot));
  assert.deepEqual(recorded[1], {
    command: "pnpm",
    args: ["consumer:types", "--", "--tarball", packedTarball],
    cwd: workspaceDir,
  });
  assert.deepEqual(recorded[2], {
    command: "pnpm",
    args: [
      "--filter",
      "@cli-contract/example",
      "release:verify",
      "--",
      "--tarball",
      packedTarball,
      "--node-version",
      "24.0.0",
    ],
    cwd: workspaceDir,
  });
  assert.deepEqual(recorded[3], {
    command: "pnpm",
    args: [
      "--filter",
      "@cli-contract/example",
      "release:verify",
      "--",
      "--tarball",
      packedTarball,
      "--node-version",
      "26.14.0",
    ],
    cwd: workspaceDir,
  });

  assert.doesNotMatch(stderr.read(), /skipped/i);
  const outputLines = stdout.read().trim().split("\n");
  const lastLine = outputLines[outputLines.length - 1];
  assert.ok(lastLine !== undefined);
  assert.deepEqual(JSON.parse(lastLine), summary);

  assert.deepEqual(await readdir(tempRoot), []);
});

async function packFixtureTarball(
  workspaceDir: string,
  destinationDir: string,
): Promise<string> {
  await mkdir(destinationDir, { recursive: true });
  runRealCommand(
    "pnpm",
    ["--filter", corePackage, "pack", "--pack-destination", destinationDir],
    workspaceDir,
  );
  const files = await readdir(destinationDir);
  assert.equal(files.length, 1);
  return resolve(destinationDir, files[0]!);
}

async function computeSha256(
  filePath: string,
): Promise<{ readonly hex: string; readonly sri: string }> {
  const bytes = await readFile(filePath);
  return {
    hex: createHash("sha256").update(bytes).digest("hex"),
    sri: `sha256-${createHash("sha256").update(bytes).digest("base64")}`,
  };
}

void test("reuses an explicit --tarball without re-packing and verifies optional --sha256 in SRI or hex", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-tarball-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const externalDir = resolve(scratchRoot, "external-artifacts");
  const tarball = await packFixtureTarball(workspaceDir, externalDir);
  const { hex, sri } = await computeSha256(tarball);

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  for (const args of [
    ["--tarball", relative(workspaceDir, tarball)],
    ["--tarball", tarball, "--sha256", sri],
    ["--tarball", tarball, "--sha256", hex.toUpperCase()],
  ]) {
    const recorded: RecordedCommand[] = [];
    const stdout = createTextRecorder();
    const stderr = createTextRecorder();

    const summary = await verifyPackedRelease({
      args,
      cwd: workspaceDir,
      repositoryRoot: workspaceDir,
      tempRoot,
      runtimeMetadata: testRuntimeMetadata,
      stdout: stdout.stream,
      stderr: stderr.stream,
      runCommand: (command, commandArgs, cwd) => {
        recorded.push({ command, args: commandArgs, cwd });
        return "";
      },
    });

    assert.equal(summary.package.tarball, tarball);
    assert.equal(summary.package.version, defaultVersion);
    assert.equal(
      recorded.some((entry) => entry.args.includes("pack")),
      false,
    );
    assert.equal(recorded.length, 3);
    assert.deepEqual(recorded[0], {
      command: "pnpm",
      args: ["consumer:types", "--", "--tarball", tarball],
      cwd: workspaceDir,
    });
    assert.deepEqual(await readdir(tempRoot), []);
    assert.equal((await lstat(tarball)).isFile(), true);
  }
});

void test("rejects invalid --tarball and --sha256 inputs without packing or deleting external files", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-tarball-err-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const externalDir = resolve(scratchRoot, "external-artifacts");
  const tarball = await packFixtureTarball(workspaceDir, externalDir);
  const { hex, sri } = await computeSha256(tarball);

  const symlinkTarball = resolve(externalDir, "symlink.tgz");
  let createdFileSymlink = false;
  try {
    await symlink(tarball, symlinkTarball);
    createdFileSymlink = true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (
      process.platform !== "win32" ||
      (code !== "EPERM" && code !== "EACCES")
    ) {
      throw error;
    }
  }

  const nonTgzFile = resolve(externalDir, "artifact.zip");
  await writeFile(nonTgzFile, await readFile(tarball));

  const missingTarball = resolve(externalDir, "does-not-exist.tgz");
  const badHex = `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
  const badSri = `sha256-${sri.slice("sha256-".length, -2)}AA=`.replace(
    /==$/,
    "=",
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const cases: readonly {
    readonly args: readonly string[];
    readonly pattern: RegExp;
  }[] = [
    { args: ["--tarball", missingTarball], pattern: /ENOENT|exist|regular/i },
    ...(createdFileSymlink
      ? [{ args: ["--tarball", symlinkTarball], pattern: /regular tgz/i }]
      : []),
    { args: ["--tarball", nonTgzFile], pattern: /regular tgz/i },
    {
      args: ["--tarball", tarball, "--sha256", badHex],
      pattern: /sha-?256|integrity|mismatch/i,
    },
    {
      args: ["--tarball", tarball, "--sha256", badSri],
      pattern: /sha-?256|integrity|mismatch/i,
    },
    {
      args: ["--tarball", tarball, "--sha256", "not-a-digest"],
      pattern: /--sha256|format|digest/i,
    },
    { args: ["--sha256", hex], pattern: /Usage|--tarball/i },
    {
      args: ["--tarball", tarball, "--pack-dir", externalDir],
      pattern: /Usage|combine|mutually exclusive/i,
    },
    { args: ["--tarball", "--pack-dir"], pattern: /Usage/i },
    { args: ["--unknown"], pattern: /Usage/i },
  ];

  for (const testCase of cases) {
    const recorded: RecordedCommand[] = [];
    const stderr = createTextRecorder();

    await assert.rejects(
      () =>
        verifyPackedRelease({
          args: testCase.args,
          cwd: workspaceDir,
          repositoryRoot: workspaceDir,
          tempRoot,
          runtimeMetadata: testRuntimeMetadata,
          stderr: stderr.stream,
          runCommand: (command, commandArgs, cwd) => {
            recorded.push({ command, args: commandArgs, cwd });
            return "";
          },
        }),
      testCase.pattern,
    );

    assert.equal(recorded.length, 0);
    assert.deepEqual(await readdir(tempRoot), []);
    assert.equal((await lstat(tarball)).isFile(), true);
  }
});

async function createPackDir(
  packDir: string,
  plan: unknown,
  tarballSource?: string,
  tarballFilename = `boringparts-cli-contract-${defaultVersion}.tgz`,
): Promise<string> {
  const packagesDir = resolve(packDir, "packages");
  await mkdir(packagesDir, { recursive: true });
  await writeFile(
    resolve(packDir, "publish-plan.json"),
    `${JSON.stringify(plan)}\n`,
    "utf8",
  );
  const packedFile = resolve(packagesDir, tarballFilename);
  if (tarballSource !== undefined) {
    await copyFile(tarballSource, packedFile);
  }
  return packedFile;
}

void test("consumes valid --pack-dir without re-packing and leaves pack-dir intact", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-packdir-ok-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const builtTarball = await packFixtureTarball(
    workspaceDir,
    resolve(scratchRoot, "built"),
  );
  const { sri } = await computeSha256(builtTarball);
  const packDir = resolve(scratchRoot, "changesets-pack");
  const tarballFilename = basename(builtTarball);
  const packedFile = await createPackDir(
    packDir,
    {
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
    },
    builtTarball,
    tarballFilename,
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });
  const recorded: RecordedCommand[] = [];
  const stdout = createTextRecorder();
  const stderr = createTextRecorder();

  const summary = await verifyPackedRelease({
    args: ["--pack-dir", packDir],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    runtimeMetadata: testRuntimeMetadata,
    stdout: stdout.stream,
    stderr: stderr.stream,
    runCommand: (command, args, cwd) => {
      recorded.push({ command, args, cwd });
      return "";
    },
  });

  assert.equal(summary.package.tarball, packedFile);
  assert.equal(summary.package.version, defaultVersion);
  assert.equal(recorded.length, 3);
  assert.equal(
    recorded.some((entry) => entry.args.includes("pack")),
    false,
  );
  assert.deepEqual(await readdir(tempRoot), []);
  assert.equal((await lstat(packedFile)).isFile(), true);
});

void test("rejects explicit --pack-dir when plan is empty, artifact is missing, or integrity/version fails without fallback", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-packdir-err-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const builtTarball = await packFixtureTarball(
    workspaceDir,
    resolve(scratchRoot, "built"),
  );
  const { sri } = await computeSha256(builtTarball);
  const tarballFilename = basename(builtTarball);

  const emptyPlanDir = resolve(scratchRoot, "empty-plan");
  await createPackDir(emptyPlanDir, { version: 1, plan: [] });

  const missingTarballDir = resolve(scratchRoot, "missing-tarball");
  await createPackDir(missingTarballDir, {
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
  });

  const escapingTarball = resolve(scratchRoot, "escape.tgz");
  await copyFile(builtTarball, escapingTarball);
  const escapeDir = resolve(scratchRoot, "escape-plan");
  await createPackDir(escapeDir, {
    version: 1,
    plan: [
      [
        {
          kind: "publish",
          name: corePackage,
          version: defaultVersion,
          tarball: {
            path: "../escape.tgz",
            integrity: sri,
          },
        },
      ],
    ],
  });

  const badIntegrityDir = resolve(scratchRoot, "bad-integrity");
  await createPackDir(
    badIntegrityDir,
    {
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
    },
    builtTarball,
    tarballFilename,
  );

  const versionMismatchDir = resolve(scratchRoot, "version-mismatch");
  await createPackDir(
    versionMismatchDir,
    {
      version: 1,
      plan: [
        [
          {
            kind: "publish",
            name: corePackage,
            version: "0.7.3",
            tarball: {
              path: `packages/${tarballFilename}`,
              integrity: sri,
            },
          },
        ],
      ],
    },
    builtTarball,
    tarballFilename,
  );

  const extraFileDir = resolve(scratchRoot, "extra-file");
  await createPackDir(
    extraFileDir,
    {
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
    },
    builtTarball,
    tarballFilename,
  );
  await writeFile(resolve(extraFileDir, "packages/extra.tgz"), "extra", "utf8");

  const validTargetDir = resolve(scratchRoot, "valid-target-dir");
  await createPackDir(
    validTargetDir,
    {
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
    },
    builtTarball,
    tarballFilename,
  );
  const symlinkPackDir = resolve(scratchRoot, "symlink-pack-dir");
  await symlink(
    validTargetDir,
    symlinkPackDir,
    process.platform === "win32" ? "junction" : "dir",
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const cases: readonly {
    readonly dir: string;
    readonly pattern: RegExp;
  }[] = [
    { dir: symlinkPackDir, pattern: /not a regular directory/i },
    { dir: emptyPlanDir, pattern: /no consumable Changesets publish plan/i },
    { dir: missingTarballDir, pattern: /ENOENT|no such file/i },
    { dir: escapeDir, pattern: /escapes the pack-dir/i },
    { dir: badIntegrityDir, pattern: /integrity does not match/i },
    { dir: versionMismatchDir, pattern: /plan version does not match/i },
    { dir: extraFileDir, pattern: /do not match the publish plan/i },
  ];

  for (const testCase of cases) {
    const recorded: RecordedCommand[] = [];
    const stderr = createTextRecorder();

    await assert.rejects(
      () =>
        verifyPackedRelease({
          args: ["--pack-dir", testCase.dir],
          cwd: workspaceDir,
          repositoryRoot: workspaceDir,
          tempRoot,
          runtimeMetadata: testRuntimeMetadata,
          stderr: stderr.stream,
          runCommand: (command, args, cwd) => {
            recorded.push({ command, args, cwd });
            return "";
          },
        }),
      testCase.pattern,
    );

    assert.equal(recorded.length, 0);
    assert.deepEqual(await readdir(tempRoot), []);
    assert.equal(
      (await lstat(resolve(testCase.dir, "publish-plan.json"))).isFile(),
      true,
    );
  }

  const cliResult = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "scripts/verify-packed-release.ts",
      "--pack-dir",
      emptyPlanDir,
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  );
  assert.equal(cliResult.status, 1);
  assert.match(cliResult.stderr, /no consumable Changesets publish plan/i);
  assert.equal(
    (await lstat(resolve(emptyPlanDir, "publish-plan.json"))).isFile(),
    true,
  );
});

void test("rejects defective packed archives before consumers run and cleans up temp dir", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-bad-archive-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  await writeFile(
    resolve(workspaceDir, "packages/lib/dist/index.js"),
    "export function defineCli() { return {}; }\n",
    "utf8",
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });
  const recorded: RecordedCommand[] = [];
  const stdout = createTextRecorder();
  const stderr = createTextRecorder();

  await assert.rejects(
    () =>
      verifyPackedRelease({
        args: [],
        cwd: workspaceDir,
        repositoryRoot: workspaceDir,
        tempRoot,
        runtimeMetadata: testRuntimeMetadata,
        stdout: stdout.stream,
        stderr: stderr.stream,
        runCommand: (command, args, cwd) => {
          recorded.push({ command, args, cwd });
          if (command === "pnpm" && args.includes("pack")) {
            return runRealCommand(command, args, cwd);
          }
          return "";
        },
      }),
    /source tag/i,
  );

  assert.equal(recorded.length, 1);
  assert.match(stderr.read(), /platform=/);
  assert.match(stderr.read(), /node=/);
  assert.match(stderr.read(), /boringparts-cli-contract-0\.7\.2\.tgz/);
  assert.deepEqual(await readdir(tempRoot), []);
});

void test("propagates consumer failures for defective candidate artifacts while cleaning self-owned temp dirs and keeping external tarballs", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-consumer-fail-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const sourceTag = encodeURIComponent(`${corePackage}@${defaultVersion}`);
  const header = `/** Full example: https://github.com/boringparts/cli-contract/tree/${sourceTag}/packages/example */\n`;
  await writeFile(
    resolve(workspaceDir, "packages/lib/dist/index.d.ts"),
    `${header}export {};\n`,
    "utf8",
  );
  await writeFile(
    resolve(workspaceDir, "packages/lib/dist/index.js"),
    `${header}export {};\n`,
    "utf8",
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  // Case 1: default pnpm pack path fails inside consumer:types and still removes generated temp pack dir.
  const packModeRecorded: RecordedCommand[] = [];
  const packModeStdout = createTextRecorder();
  const packModeStderr = createTextRecorder();
  await assert.rejects(
    () =>
      verifyPackedRelease({
        args: [],
        cwd: workspaceDir,
        repositoryRoot: workspaceDir,
        tempRoot,
        runtimeMetadata: testRuntimeMetadata,
        stdout: packModeStdout.stream,
        stderr: packModeStderr.stream,
        runCommand: (command, args, cwd) => {
          packModeRecorded.push({ command, args, cwd });
          if (command === "pnpm" && args.includes("pack")) {
            return runRealCommand(command, args, cwd);
          }
          if (command === "pnpm" && args[0] === "consumer:types") {
            const tarballArg = args[args.indexOf("--tarball") + 1]!;
            const dts = spawnSync(
              process.execPath,
              [
                "--input-type=module",
                "--conditions=source",
                "-e",
                'import { readTarArchive } from "./scripts/verify-packed-release.ts"; const a = await readTarArchive(process.argv[1]); process.stdout.write(a.get("dist/index.d.ts")?.toString("utf8") ?? "");',
                tarballArg,
              ],
              { cwd: repositoryRoot, encoding: "utf8" },
            ).stdout;
            if (!dts.includes("defineCli")) {
              throw new Error("pnpm consumer:types failed: missing defineCli");
            }
          }
          return "";
        },
      }),
    /missing defineCli/i,
  );
  assert.equal(packModeRecorded.length, 2);
  assert.deepEqual(await readdir(tempRoot), []);
  assert.match(packModeStderr.read(), /source=pack/);

  // Case 2: explicit --tarball fails during Node 24 runtime verification and preserves the external tarball.
  const externalDir = resolve(scratchRoot, "external");
  const defectiveTarball = await packFixtureTarball(workspaceDir, externalDir);
  const tarballModeRecorded: RecordedCommand[] = [];
  const tarballModeStderr = createTextRecorder();
  await assert.rejects(
    () =>
      verifyPackedRelease({
        args: ["--tarball", defectiveTarball],
        cwd: workspaceDir,
        repositoryRoot: workspaceDir,
        tempRoot,
        runtimeMetadata: testRuntimeMetadata,
        stderr: tarballModeStderr.stream,
        runCommand: (command, args, cwd) => {
          tarballModeRecorded.push({ command, args, cwd });
          if (command === "pnpm" && args.includes("release:verify")) {
            const tarballArg = args[args.indexOf("--tarball") + 1]!;
            const js = spawnSync(
              process.execPath,
              [
                "--input-type=module",
                "--conditions=source",
                "-e",
                'import { readTarArchive } from "./scripts/verify-packed-release.ts"; const a = await readTarArchive(process.argv[1]); process.stdout.write(a.get("dist/index.js")?.toString("utf8") ?? "");',
                tarballArg,
              ],
              { cwd: repositoryRoot, encoding: "utf8" },
            ).stdout;
            if (!js.includes("defineCli")) {
              throw new Error(
                "pnpm release:verify failed on Node 24.0.0: defineCli export is missing",
              );
            }
          }
          return "";
        },
      }),
    /release:verify failed on Node 24\.0\.0/i,
  );
  assert.equal(tarballModeRecorded.length, 2);
  assert.deepEqual(await readdir(tempRoot), []);
  assert.equal((await lstat(defectiveTarball)).isFile(), true);
  assert.match(tarballModeStderr.read(), /source=tarball/);

  // Case 3: real CLI subprocess rejects a static-defective --tarball and leaves it intact.
  const badExportsDir = resolve(scratchRoot, "bad-exports-workspace");
  await createFixtureWorkspace(badExportsDir);
  const badManifest = createValidPackageManifest();
  await writeFile(
    resolve(badExportsDir, "workspace/packages/lib/package.json"),
    `${JSON.stringify({
      ...badManifest,
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      },
    })}\n`,
    "utf8",
  );
  const badExportsTarball = await packFixtureTarball(
    resolve(badExportsDir, "workspace"),
    resolve(scratchRoot, "external-bad-exports"),
  );
  const cliResult = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "scripts/verify-packed-release.ts",
      "--tarball",
      badExportsTarball,
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  );
  assert.equal(cliResult.status, 1);
  assert.match(cliResult.stderr, /exports is missing \.\/node/i);
  assert.equal((await lstat(badExportsTarball)).isFile(), true);
});

function createTarHeaderBlock(options: {
  readonly name: string;
  readonly size: number;
  readonly sizeText?: string;
  readonly typeflag?: string;
  readonly prefix?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(options.name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(
    options.sizeText !== undefined
      ? `${options.sizeText}\0`
      : `${options.size.toString(8).padStart(11, "0")}\0`,
    124,
    12,
    "ascii",
  );
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(options.typeflag ?? "0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (options.prefix !== undefined) {
    header.write(options.prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function createTarEntryBuffers(options: {
  readonly name: string;
  readonly content: Buffer | string;
  readonly typeflag?: string;
  readonly prefix?: string;
}): readonly Buffer[] {
  const payload =
    typeof options.content === "string"
      ? Buffer.from(options.content, "utf8")
      : options.content;
  const paddedSize = Math.ceil(payload.length / 512) * 512;
  const padding = Buffer.alloc(paddedSize - payload.length, 0);
  return [
    createTarHeaderBlock({
      name: options.name,
      size: payload.length,
      ...(options.typeflag === undefined ? {} : { typeflag: options.typeflag }),
      ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    }),
    payload,
    padding,
  ];
}

function createPaxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let totalLength = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const record = `${totalLength}${body}`;
    const byteLength = Buffer.byteLength(record, "utf8");
    if (byteLength === totalLength) return record;
    totalLength = byteLength;
  }
}

function createTarArchiveBuffer(chunks: readonly Buffer[]): Buffer {
  return Buffer.concat([...chunks, Buffer.alloc(1024, 0)]);
}

void test("isPathWithinDirectory validates POSIX, Windows, and spaced non-ASCII OS boundaries", async (t) => {
  // POSIX path semantics
  assert.equal(
    isPathWithinDirectory(
      "/tmp/pack dir",
      "/tmp/pack dir/packages/lib.tgz",
      path.posix,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(
      "/tmp/工作区 空间",
      "/tmp/工作区 空间/packages/用户.tgz",
      path.posix,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory("/tmp/pack", "/tmp/pack", path.posix),
    false,
  );
  assert.equal(
    isPathWithinDirectory("/tmp/pack", "/tmp/pack-sibling/lib.tgz", path.posix),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "/tmp/pack",
      "/tmp/pack/../other/lib.tgz",
      path.posix,
    ),
    false,
  );

  // Windows path semantics (drive letters, spaces, non-ASCII, cross-drive, sibling escape)
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\开发者 名\\pack dir",
      "C:\\Users\\开发者 名\\pack dir\\packages\\lib.tgz",
      path.win32,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(
      "c:\\Users\\dev\\pack",
      "C:\\Users\\dev\\pack\\packages\\lib.tgz",
      path.win32,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\pack",
      "D:\\Users\\dev\\pack\\packages\\lib.tgz",
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\pack",
      "C:\\Users\\dev\\pack-sibling\\lib.tgz",
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\pack",
      "C:\\Users\\dev\\pack\\..\\outside.tgz",
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "\\\\server\\share\\pack",
      "\\\\server\\other\\pack\\lib.tgz",
      path.win32,
    ),
    false,
  );

  // Real native OS temp directory with spaces and non-ASCII characters
  const nativeRoot = await mkdtemp(
    resolve(tmpdir(), "path boundary 边界 测试 "),
  );
  t.after(async () => {
    await rm(nativeRoot, { recursive: true, force: true });
  });
  const allowedDir = resolve(nativeRoot, "pack 目标");
  const siblingDir = resolve(nativeRoot, "pack 目标-sibling");
  await mkdir(resolve(allowedDir, "sub dir"), { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  assert.equal(
    isPathWithinDirectory(
      allowedDir,
      resolve(allowedDir, "sub dir", "pkg.tgz"),
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(allowedDir, resolve(siblingDir, "pkg.tgz")),
    false,
  );
});

void test("cross-platform command resolution handles pnpm, Windows .cmd, tsc, and isolated env", async (t) => {
  const scratchRoot = await mkdtemp(resolve(tmpdir(), "cmd resolve 路径 "));
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const binDir = resolve(scratchRoot, "bin dir");
  await mkdir(binDir, { recursive: true });
  const pnpmCjs = resolve(binDir, "pnpm.cjs");
  writeFileSync(pnpmCjs, "// pnpm cjs\n", "utf8");
  const pnpmCmd = resolve(binDir, "pnpm.cmd");
  writeFileSync(pnpmCmd, "@echo off\r\n", "utf8");
  const pnpmExe = resolve(binDir, "pnpm.exe");
  writeFileSync(pnpmExe, "", "utf8");

  assert.deepEqual(
    pathDirectories({ PATH: "/usr/local/bin:/custom bin/dir:" }, "linux"),
    ["/usr/local/bin", "/custom bin/dir"],
  );
  assert.deepEqual(pathDirectories({ Path: "/ignored/on/posix" }, "linux"), []);
  assert.deepEqual(
    pathDirectories({ Path: '"C:\\Program Files\\bin";D:\\tools;' }, "win32"),
    ["C:\\Program Files\\bin", "D:\\tools"],
  );

  assert.deepEqual(
    resolvePnpmCommand({
      platform: "win32",
      env: { npm_execpath: pnpmCjs },
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    }),
    ["C:\\Program Files\\nodejs\\node.exe", pnpmCjs],
  );
  assert.deepEqual(
    resolvePnpmCommand({
      platform: "win32",
      env: { Path: `"${binDir}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    }),
    [pnpmExe],
  );
  assert.deepEqual(
    resolvePnpmCommand({
      platform: "win32",
      env: { Path: binDir, PATHEXT: ".CMD" },
    }),
    [pnpmCmd],
  );
  if (process.platform !== "win32") {
    const posixPnpm = resolve(binDir, "pnpm");
    writeFileSync(posixPnpm, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(posixPnpm, 0o755);
    assert.deepEqual(
      resolvePnpmCommand({
        platform: "linux",
        env: { PATH: binDir },
      }),
      [posixPnpm],
    );
  }

  const cmdSpawn = prepareCommandSpawn(
    [pnpmCmd],
    [
      "--filter",
      "@boringparts/cli-contract",
      "pack",
      "--pack-destination",
      scratchRoot,
    ],
    { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
  );
  assert.equal(cmdSpawn.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmdSpawn.shell, false);
  assert.equal(cmdSpawn.windowsVerbatimArguments, true);
  assert.deepEqual(cmdSpawn.args.slice(0, 3), ["/d", "/s", "/c"]);

  const projectDir = resolve(scratchRoot, "consumer 项目");
  const tsBinDir = resolve(projectDir, "node_modules/typescript/bin");
  mkdirSync(tsBinDir, { recursive: true });
  writeFileSync(
    resolve(projectDir, "package.json"),
    JSON.stringify({ name: "consumer", private: true }),
  );
  writeFileSync(
    resolve(projectDir, "node_modules/typescript/package.json"),
    JSON.stringify({
      name: "typescript",
      version: "7.0.2",
      exports: { "./package.json": "./package.json" },
      bin: { tsc: "./bin/tsc" },
    }),
  );
  const tscEntry = resolve(tsBinDir, "tsc");
  writeFileSync(tscEntry, "// tsc\n", "utf8");
  assert.deepEqual(resolveTscCommand(projectDir, "/custom/node"), [
    "/custom/node",
    tscEntry,
  ]);

  const aliasDir = resolve(scratchRoot, "alias 项目");
  const ts7BinDir = resolve(aliasDir, "node_modules/typescript-7/bin");
  mkdirSync(ts7BinDir, { recursive: true });
  writeFileSync(
    resolve(aliasDir, "package.json"),
    JSON.stringify({ name: "alias", private: true }),
  );
  writeFileSync(
    resolve(aliasDir, "node_modules/typescript-7/package.json"),
    JSON.stringify({
      name: "typescript",
      version: "7.0.2",
      exports: { "./package.json": "./package.json" },
      bin: { tsc: "./bin/tsc" },
    }),
  );
  const ts7Entry = resolve(ts7BinDir, "tsc");
  writeFileSync(ts7Entry, "// tsc\n", "utf8");
  assert.deepEqual(resolveTscCommand(aliasDir, "/custom/node"), [
    "/custom/node",
    ts7Entry,
  ]);

  const isolated = buildIsolatedEnv({
    Path: "C:\\Windows\\System32",
    NODE_PATH: "/workspace/node_modules/.pnpm/node_modules",
    PNPM_PACKAGE_NAME: "cli-contract",
    INIT_CWD: "/workspace",
    npm_execpath: "/usr/local/bin/pnpm",
    npm_package_name: "cli-contract",
    HOME: "/home/dev",
  });
  assert.equal(isolated.Path, "C:\\Windows\\System32");
  assert.equal(Object.hasOwn(isolated, "PATH"), false);
  assert.equal(Object.hasOwn(isolated, "NODE_PATH"), false);
  assert.equal(Object.hasOwn(isolated, "PNPM_PACKAGE_NAME"), false);
  assert.equal(Object.hasOwn(isolated, "INIT_CWD"), false);
  assert.equal(Object.hasOwn(isolated, "npm_execpath"), false);
  assert.equal(Object.hasOwn(isolated, "npm_package_name"), false);
  assert.equal(isolated.HOME, "/home/dev");
});

void test("installIsolatedDependencies runs --prefer-offline directly and propagates failures", () => {
  const calls: string[][] = [];
  installIsolatedDependencies("/tmp/fake-project", (args) => {
    calls.push([...args]);
    return { status: 0, stdout: "", stderr: "", error: undefined };
  });
  assert.deepEqual(calls, [
    ["install", "--ignore-scripts", "--prefer-offline"],
  ]);

  const failureCalls: string[][] = [];
  assert.throws(
    () =>
      installIsolatedDependencies("/tmp/fake-project", (args) => {
        failureCalls.push([...args]);
        return {
          status: 1,
          stdout: "",
          stderr: "ETIMEDOUT",
          error: undefined,
        };
      }),
    /ETIMEDOUT/,
  );
  assert.deepEqual(failureCalls, [
    ["install", "--ignore-scripts", "--prefer-offline"],
  ]);

  assert.throws(
    () =>
      installIsolatedDependencies("/tmp/fake-project", () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawn ENOENT"),
      })),
    /spawn ENOENT/,
  );
});

void test("parseTarArchive and readTarArchive preserve exact LF/CRLF bytes, support ustar prefix and PAX, and reject escapes", async (t) => {
  const scratchRoot = await mkdtemp(resolve(tmpdir(), "tar parser 路径 "));
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const paxRecord = createPaxRecord(
    "path",
    "package/dist/very/deep/nested/pax-entry.js",
  );
  const tarBuf = createTarArchiveBuffer([
    ...createTarEntryBuffers({
      name: "pax_global_header",
      typeflag: "g",
      content: createPaxRecord("comment", "commit-sha"),
    }),
    ...createTarEntryBuffers({
      name: "package/package.json",
      content: '{"name":"@boringparts/cli-contract"}\n',
    }),
    ...createTarEntryBuffers({
      name: "dist/crlf-preserved.txt",
      prefix: "package",
      content: "line1\r\nline2\n",
    }),
    ...createTarEntryBuffers({
      name: "PaxHeader/entry",
      typeflag: "x",
      content: paxRecord,
    }),
    ...createTarEntryBuffers({
      name: "package/truncated",
      content: "export const ok = true;\n",
    }),
  ]);

  const parsed = parseTarArchive(tarBuf, "memory.tgz");
  assert.deepEqual(
    [...parsed.keys()],
    [
      "package.json",
      "dist/crlf-preserved.txt",
      "dist/very/deep/nested/pax-entry.js",
    ],
  );
  assert.equal(
    parsed.get("package.json")?.toString("utf8"),
    '{"name":"@boringparts/cli-contract"}\n',
  );
  assert.equal(
    parsed.get("dist/crlf-preserved.txt")?.toString("utf8"),
    "line1\r\nline2\n",
  );
  assert.equal(
    parsed.get("dist/very/deep/nested/pax-entry.js")?.toString("utf8"),
    "export const ok = true;\n",
  );

  const tgzPath = resolve(scratchRoot, "archive 测试.tgz");
  await writeFile(tgzPath, gzipSync(tarBuf));
  const fromFile = await readTarArchive(tgzPath);
  assert.deepEqual([...fromFile.keys()], [...parsed.keys()]);

  // Reject unsafe or malformed archive entries
  for (const badChunks of [
    createTarEntryBuffers({ name: "outside/file.txt", content: "x\n" }),
    createTarEntryBuffers({ name: "package/../escape.js", content: "x\n" }),
    createTarEntryBuffers({ name: "package\\dist\\win.js", content: "x\n" }),
    createTarEntryBuffers({
      name: "package/dist/link.js",
      typeflag: "2",
      content: "",
    }),
    [
      createTarHeaderBlock({
        name: "package/dist/bad-octal.js",
        size: 0,
        sizeText: "00000000018",
      }),
    ],
    [
      createTarHeaderBlock({
        name: "package/dist/bad-size-char.js",
        size: 0,
        sizeText: "0000000012x",
      }),
    ],
    [
      ...createTarEntryBuffers({ name: "package/package.json", content: "{}" }),
      ...createTarEntryBuffers({ name: "package/package.json", content: "{}" }),
    ],
  ]) {
    assert.throws(() =>
      parseTarArchive(createTarArchiveBuffer(badChunks), "bad.tgz"),
    );
  }
});

void test("supports package and runtime verification scopes via CLI flags and CLI_CONTRACT_VERIFY_* env vars", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-scopes-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const externalDir = resolve(scratchRoot, "external");
  const tarball = await packFixtureTarball(workspaceDir, externalDir);
  const { sri } = await computeSha256(tarball);

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  // Case 1: --scope package runs static checks + TS matrix only (skips runtime consumer)
  const packageRecorded: RecordedCommand[] = [];
  const packageSummary = await verifyPackedRelease({
    args: ["--tarball", tarball, "--sha256", sri, "--scope", "package"],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    env: {},
    runtimeMetadata: testRuntimeMetadata,
    stdout: createTextRecorder().stream,
    stderr: createTextRecorder().stream,
    runCommand: (command, args, cwd) => {
      packageRecorded.push({ command, args, cwd });
      return "";
    },
  });
  assert.equal(packageSummary.scope, "package");
  assert.equal(packageSummary.package.consumerTypesVerified, true);
  assert.deepEqual(packageSummary.package.runtimes, []);
  assert.deepEqual(packageRecorded, [
    {
      command: "pnpm",
      args: ["consumer:types", "--", "--tarball", tarball],
      cwd: workspaceDir,
    },
  ]);

  // Case 2: runtime scope via env vars runs dual-Node example consumer only (skips TS matrix and repo LICENSE comparison)
  await writeFile(
    resolve(workspaceDir, "LICENSE"),
    "Different CRLF local license\r\n",
    "utf8",
  );
  const runtimeRecorded: RecordedCommand[] = [];
  const runtimeSummary = await verifyPackedRelease({
    args: [],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    env: {
      CLI_CONTRACT_VERIFY_TARBALL: tarball,
      CLI_CONTRACT_VERIFY_SHA256: sri,
      CLI_CONTRACT_VERIFY_SCOPE: "runtime",
    },
    runtimeMetadata: testRuntimeMetadata,
    stdout: createTextRecorder().stream,
    stderr: createTextRecorder().stream,
    runCommand: (command, args, cwd) => {
      runtimeRecorded.push({ command, args, cwd });
      return "";
    },
  });
  assert.equal(runtimeSummary.scope, "runtime");
  assert.equal(runtimeSummary.package.consumerTypesVerified, false);
  assert.deepEqual(runtimeSummary.package.runtimes, ["24.0.0", "26.14.0"]);
  assert.equal(runtimeRecorded.length, 2);
  assert.equal(
    runtimeRecorded.some((entry) => entry.args.includes("consumer:types")),
    false,
  );
  assert.equal(
    runtimeRecorded.some((entry) => entry.args.includes("pack")),
    false,
  );
  assert.deepEqual(runtimeRecorded[0], {
    command: "pnpm",
    args: [
      "--filter",
      "@cli-contract/example",
      "release:verify",
      "--",
      "--tarball",
      tarball,
      "--node-version",
      "24.0.0",
    ],
    cwd: workspaceDir,
  });
  assert.deepEqual(runtimeRecorded[1], {
    command: "pnpm",
    args: [
      "--filter",
      "@cli-contract/example",
      "release:verify",
      "--",
      "--tarball",
      tarball,
      "--node-version",
      "26.14.0",
    ],
    cwd: workspaceDir,
  });

  // Case 3: runtime scope with --pack-dir env var validates publish-plan, identity, version, and integrity
  const packDir = resolve(scratchRoot, "pack-dir-runtime");
  const tarballFilename = basename(tarball);
  const packedFile = await createPackDir(
    packDir,
    {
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
    },
    tarball,
    tarballFilename,
  );
  const packDirRecorded: RecordedCommand[] = [];
  const packDirSummary = await verifyPackedRelease({
    args: [],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    env: {
      CLI_CONTRACT_VERIFY_PACK_DIR: packDir,
      CLI_CONTRACT_VERIFY_SCOPE: "runtime",
    },
    runtimeMetadata: testRuntimeMetadata,
    stdout: createTextRecorder().stream,
    stderr: createTextRecorder().stream,
    runCommand: (command, args, cwd) => {
      packDirRecorded.push({ command, args, cwd });
      return "";
    },
  });
  assert.equal(packDirSummary.scope, "runtime");
  assert.equal(packDirSummary.package.tarball, packedFile);
  assert.equal(packDirRecorded.length, 2);

  // Case 4: explicit --scope all runs both TS matrix and dual-Node consumer
  await writeFile(
    resolve(workspaceDir, "LICENSE"),
    await readFile(resolve(repositoryRoot, "LICENSE"), "utf8"),
    "utf8",
  );
  const allRecorded: RecordedCommand[] = [];
  const allSummary = await verifyPackedRelease({
    args: ["--tarball", tarball, "--sha256", sri, "--scope", "all"],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    env: {},
    runtimeMetadata: testRuntimeMetadata,
    stdout: createTextRecorder().stream,
    stderr: createTextRecorder().stream,
    runCommand: (command, args, cwd) => {
      allRecorded.push({ command, args, cwd });
      return "";
    },
  });
  assert.equal(allSummary.scope, "all");
  assert.equal(allSummary.package.consumerTypesVerified, true);
  assert.deepEqual(allSummary.package.runtimes, ["24.0.0", "26.14.0"]);
  assert.equal(allRecorded.length, 3);
  assert.deepEqual(await readdir(tempRoot), []);
});

void test("rejects invalid scopes, CLI/env conflicts, missing runtime artifacts, and bad env inputs without pnpm pack fallback", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-scope-err-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const externalDir = resolve(scratchRoot, "external");
  const tarball = await packFixtureTarball(workspaceDir, externalDir);
  const { sri } = await computeSha256(tarball);

  // Also test a tarball containing a forbidden src/ file in runtime scope
  const leakyWorkspaceDir = await createFixtureWorkspace(
    resolve(scratchRoot, "leaky"),
  );
  await mkdir(resolve(leakyWorkspaceDir, "packages/lib/src"), {
    recursive: true,
  });
  await writeFile(
    resolve(leakyWorkspaceDir, "packages/lib/src/leak.ts"),
    "export const leak = true;\n",
    "utf8",
  );
  await writeFile(
    resolve(leakyWorkspaceDir, "packages/lib/package.json"),
    `${JSON.stringify({
      ...createValidPackageManifest(),
      files: ["dist", "src"],
    })}\n`,
    "utf8",
  );
  const leakyTarball = await packFixtureTarball(
    leakyWorkspaceDir,
    resolve(scratchRoot, "leaky-external"),
  );
  const leakySha = (await computeSha256(leakyTarball)).sri;

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const badCases: readonly {
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly pattern: RegExp;
  }[] = [
    {
      args: ["--scope", "bogus"],
      env: {},
      pattern: /scope|all, package, or runtime/i,
    },
    {
      args: ["--scope", "package", "--scope", "runtime"],
      env: {},
      pattern: /Usage|duplicate/i,
    },
    {
      args: ["--scope", "runtime"],
      env: {},
      pattern: /runtime.*explicit candidate/i,
    },
    {
      args: ["--scope", "runtime", "--tarball", tarball],
      env: {},
      pattern: /runtime.*--sha256|CLI_CONTRACT_VERIFY_SHA256/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_SCOPE: "runtime" },
      pattern: /runtime.*explicit candidate/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_SCOPE: "invalid" },
      pattern: /scope|all, package, or runtime/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_SCOPE: "" },
      pattern: /CLI_CONTRACT_VERIFY_SCOPE.*empty/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_TARBALL: "" },
      pattern: /CLI_CONTRACT_VERIFY_TARBALL.*empty/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_PACK_DIR: "   " },
      pattern: /CLI_CONTRACT_VERIFY_PACK_DIR.*empty/i,
    },
    {
      args: [],
      env: { CLI_CONTRACT_VERIFY_SHA256: "" },
      pattern: /CLI_CONTRACT_VERIFY_SHA256.*empty/i,
    },
    {
      args: ["--tarball", tarball],
      env: { CLI_CONTRACT_VERIFY_TARBALL: tarball },
      pattern: /conflict|both/i,
    },
    {
      args: ["--tarball", tarball, "--sha256", sri],
      env: { CLI_CONTRACT_VERIFY_SHA256: sri },
      pattern: /conflict|both/i,
    },
    {
      args: ["--pack-dir", externalDir],
      env: { CLI_CONTRACT_VERIFY_PACK_DIR: externalDir },
      pattern: /conflict|both/i,
    },
    {
      args: ["--scope", "package"],
      env: { CLI_CONTRACT_VERIFY_SCOPE: "package" },
      pattern: /conflict|both/i,
    },
    {
      args: [],
      env: {
        CLI_CONTRACT_VERIFY_TARBALL: tarball,
        CLI_CONTRACT_VERIFY_PACK_DIR: externalDir,
      },
      pattern: /Usage|combine|conflict|mutually exclusive/i,
    },
    {
      args: [],
      env: {
        CLI_CONTRACT_VERIFY_TARBALL: leakyTarball,
        CLI_CONTRACT_VERIFY_SHA256: leakySha,
        CLI_CONTRACT_VERIFY_SCOPE: "runtime",
      },
      pattern: /non-public directory|outside dist/i,
    },
  ];

  for (const testCase of badCases) {
    const recorded: RecordedCommand[] = [];
    await assert.rejects(
      () =>
        verifyPackedRelease({
          args: testCase.args,
          cwd: workspaceDir,
          repositoryRoot: workspaceDir,
          tempRoot,
          env: testCase.env,
          runtimeMetadata: testRuntimeMetadata,
          stderr: createTextRecorder().stream,
          runCommand: (command, args, cwd) => {
            recorded.push({ command, args, cwd });
            return "";
          },
        }),
      testCase.pattern,
    );
    assert.equal(recorded.length, 0);
    assert.deepEqual(await readdir(tempRoot), []);
  }

  // Real subprocess checks via env vars: empty tarball and mismatched sha256 fail with exit code 1 and never pack
  for (const envOverrides of [
    {
      CLI_CONTRACT_VERIFY_TARBALL: "",
      CLI_CONTRACT_VERIFY_SCOPE: "runtime",
    },
    {
      CLI_CONTRACT_VERIFY_TARBALL: tarball,
      CLI_CONTRACT_VERIFY_SHA256: `sha256-${"A".repeat(43)}=`,
      CLI_CONTRACT_VERIFY_SCOPE: "runtime",
    },
  ]) {
    const cliResult = spawnSync(
      process.execPath,
      ["--conditions=source", "scripts/verify-packed-release.ts"],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { ...process.env, ...envOverrides },
      },
    );
    assert.equal(cliResult.status, 1);
    assert.doesNotMatch(cliResult.stdout, /pnpm pack/i);
  }
});

void test("supports --plan-only for --pack-dir without invoking consumer checks or re-packing", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "verify-packed-release-plan-only-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createFixtureWorkspace(scratchRoot);
  const builtTarball = await packFixtureTarball(
    workspaceDir,
    resolve(scratchRoot, "built"),
  );
  const { sri } = await computeSha256(builtTarball);
  const tarballFilename = basename(builtTarball);

  const validPackDir = resolve(scratchRoot, "valid-pack-dir");
  const packedFile = await createPackDir(
    validPackDir,
    {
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
    },
    builtTarball,
    tarballFilename,
  );

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });
  const recorded: RecordedCommand[] = [];
  const stdout = createTextRecorder();
  const stderr = createTextRecorder();

  const summary = await verifyPackedRelease({
    args: ["--pack-dir", validPackDir, "--plan-only"],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    tempRoot,
    env: {},
    runtimeMetadata: testRuntimeMetadata,
    stdout: stdout.stream,
    stderr: stderr.stream,
    runCommand: (command, args, cwd) => {
      recorded.push({ command, args, cwd });
      return "";
    },
  });

  assert.equal(summary.planOnly, true);
  assert.equal(summary.package.tarball, packedFile);
  assert.equal(summary.package.version, defaultVersion);
  assert.equal(summary.package.consumerTypesVerified, false);
  assert.deepEqual(summary.package.runtimes, []);
  assert.equal(recorded.length, 0);
  assert.deepEqual(await readdir(tempRoot), []);

  const emptyPlanDir = resolve(scratchRoot, "empty-plan-dir");
  await createPackDir(emptyPlanDir, { version: 1, plan: [] });
  await assert.rejects(
    () =>
      verifyPackedRelease({
        args: ["--pack-dir", emptyPlanDir, "--plan-only"],
        cwd: workspaceDir,
        repositoryRoot: workspaceDir,
        tempRoot,
        env: {},
        runtimeMetadata: testRuntimeMetadata,
        stderr: createTextRecorder().stream,
        runCommand: () => "",
      }),
    /no consumable Changesets publish plan/i,
  );

  for (const invalidArgs of [
    ["--plan-only"],
    ["--tarball", builtTarball, "--plan-only"],
    ["--pack-dir", validPackDir, "--scope", "package", "--plan-only"],
    ["--pack-dir", validPackDir, "--plan-only", "--plan-only"],
  ]) {
    await assert.rejects(
      () =>
        verifyPackedRelease({
          args: invalidArgs,
          cwd: workspaceDir,
          repositoryRoot: workspaceDir,
          tempRoot,
          env: {},
          runtimeMetadata: testRuntimeMetadata,
          stderr: createTextRecorder().stream,
          runCommand: () => "",
        }),
      /--plan-only|Usage/i,
    );
  }
});
