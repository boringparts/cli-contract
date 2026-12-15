import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { basename, relative, resolve } from "node:path";
import test from "node:test";

import type { RuntimeMetadata } from "./runtime-metadata.ts";
import { verifyPackedRelease } from "./verify-packed-release.ts";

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
  await symlink(tarball, symlinkTarball);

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
    { args: ["--tarball", symlinkTarball], pattern: /regular tgz/i },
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

  const tempRoot = resolve(scratchRoot, "temp-root");
  await mkdir(tempRoot, { recursive: true });

  const cases: readonly {
    readonly dir: string;
    readonly pattern: RegExp;
  }[] = [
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
            const dts = runRealCommand(
              "tar",
              ["-xOf", tarballArg, "package/dist/index.d.ts"],
              cwd,
            );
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
            const js = runRealCommand(
              "tar",
              ["-xOf", tarballArg, "package/dist/index.js"],
              cwd,
            );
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
