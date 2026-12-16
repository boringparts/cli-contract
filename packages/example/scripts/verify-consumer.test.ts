import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { resolve } from "node:path";
import test from "node:test";

import {
  buildIsolatedEnv,
  installIsolatedDependencies,
  isPathWithinDirectory,
  parseTagNames,
  pathDirectories,
  prepareCommandSpawn,
  resolvePnpmCommand,
  resolveTargetRuntimes,
  resolveTscCommand,
} from "./verify-consumer.ts";

void test("isPathWithinDirectory accepts valid isolated entries and rejects escapes on POSIX, Windows, and OS spaced non-ASCII paths", async (t) => {
  // POSIX isolated package paths
  assert.equal(
    isPathWithinDirectory(
      "/tmp/project/node_modules/@boringparts/cli-contract",
      "/tmp/project/node_modules/@boringparts/cli-contract/dist/index.js",
      path.posix,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(
      "/tmp/project/node_modules/@boringparts/cli-contract",
      "/tmp/project/node_modules/@boringparts/cli-contract-evil/dist/index.js",
      path.posix,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "/tmp/project/node_modules/@boringparts/cli-contract",
      "/tmp/project/node_modules/@boringparts/cli-contract/../other/index.js",
      path.posix,
    ),
    false,
  );

  // Windows paths including spaces, non-ASCII, drive letters, and cross-drive escapes
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\用户 名\\project\\node_modules\\@boringparts\\cli-contract",
      "C:\\Users\\用户 名\\project\\node_modules\\@boringparts\\cli-contract\\dist\\index.js",
      path.win32,
    ),
    true,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract",
      "D:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract\\dist\\index.js",
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract",
      "C:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract-other\\dist\\index.js",
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathWithinDirectory(
      "C:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract",
      "C:\\Users\\dev\\project\\node_modules\\@boringparts\\cli-contract",
      path.win32,
    ),
    false,
  );

  // Real native OS directory with spaces and non-ASCII characters
  const nativeRoot = await mkdtemp(
    resolve(tmpdir(), "consumer boundary 边界 "),
  );
  t.after(async () => {
    await rm(nativeRoot, { recursive: true, force: true });
  });
  const installRoot = resolve(
    nativeRoot,
    "隔离 安装/@boringparts/cli-contract",
  );
  const siblingRoot = resolve(
    nativeRoot,
    "隔离 安装/@boringparts/cli-contract-sibling",
  );
  await mkdir(resolve(installRoot, "dist"), { recursive: true });
  await mkdir(resolve(siblingRoot, "dist"), { recursive: true });

  assert.equal(
    isPathWithinDirectory(installRoot, resolve(installRoot, "dist", "node.js")),
    true,
  );
  assert.equal(
    isPathWithinDirectory(installRoot, resolve(siblingRoot, "dist", "node.js")),
    false,
  );
});

void test("resolvePnpmCommand, prepareCommandSpawn, resolveNodeScriptCommand, and buildIsolatedEnv work across platforms", async (t) => {
  const scratchRoot = await mkdtemp(resolve(tmpdir(), "consumer cmd 路径 "));
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const binDir = resolve(scratchRoot, "bin spaces");
  await mkdir(binDir, { recursive: true });
  const pnpmCjs = resolve(binDir, "pnpm.cjs");
  writeFileSync(pnpmCjs, "// pnpm\n", "utf8");
  const pnpmCmd = resolve(binDir, "pnpm.cmd");
  writeFileSync(pnpmCmd, "@echo off\r\n", "utf8");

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
      env: { Path: `"${binDir}"`, PATHEXT: ".CMD" },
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

  const cmdSpawn = prepareCommandSpawn([pnpmCmd], ["run", "--silent", "test"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  });
  assert.equal(cmdSpawn.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmdSpawn.shell, false);
  assert.equal(cmdSpawn.windowsVerbatimArguments, true);
  assert.deepEqual(cmdSpawn.args.slice(0, 3), ["/d", "/s", "/c"]);

  const projectDir = resolve(scratchRoot, "consumer 项目");
  const tsBinDir = resolve(projectDir, "node_modules/typescript-7/bin");
  mkdirSync(tsBinDir, { recursive: true });
  writeFileSync(
    resolve(projectDir, "package.json"),
    JSON.stringify({ name: "consumer", private: true }),
  );
  writeFileSync(
    resolve(projectDir, "node_modules/typescript-7/package.json"),
    JSON.stringify({
      name: "typescript",
      version: "7.0.2",
      exports: { "./package.json": "./package.json" },
      bin: { tsc: "./bin/tsc" },
    }),
  );
  const tscEntry = resolve(tsBinDir, "tsc");
  writeFileSync(tscEntry, "// tsc\n", "utf8");
  assert.deepEqual(resolveTscCommand(projectDir, "/node/bin/node"), [
    "/node/bin/node",
    tscEntry,
  ]);

  const isolated = buildIsolatedEnv({
    Path: "C:\\Windows\\System32",
    NODE_PATH: "/workspace/node_modules/.pnpm/node_modules",
    PNPM_PACKAGE_NAME: "@cli-contract/example",
    INIT_CWD: "/workspace",
    npm_execpath: "/usr/local/bin/pnpm",
    npm_lifecycle_event: "release:verify",
    USERPROFILE: "C:\\Users\\dev",
  });
  assert.equal(isolated.Path, "C:\\Windows\\System32");
  assert.equal(Object.hasOwn(isolated, "NODE_PATH"), false);
  assert.equal(Object.hasOwn(isolated, "PNPM_PACKAGE_NAME"), false);
  assert.equal(Object.hasOwn(isolated, "INIT_CWD"), false);
  assert.equal(Object.hasOwn(isolated, "npm_execpath"), false);
  assert.equal(Object.hasOwn(isolated, "npm_lifecycle_event"), false);
  assert.equal(isolated.USERPROFILE, "C:\\Users\\dev");
});

void test("installIsolatedDependencies runs --prefer-offline directly and propagates failures", () => {
  const calls: string[][] = [];
  installIsolatedDependencies("/tmp/isolated", (args) => {
    calls.push([...args]);
    return { status: 0, stdout: "", stderr: "", error: undefined };
  });
  assert.deepEqual(calls, [
    ["install", "--ignore-scripts", "--prefer-offline"],
  ]);

  const failureCalls: string[][] = [];
  assert.throws(
    () =>
      installIsolatedDependencies("/tmp/isolated", (args) => {
        failureCalls.push([...args]);
        return {
          status: 1,
          stdout: "",
          stderr: "network failure",
          error: undefined,
        };
      }),
    /network failure/,
  );
  assert.deepEqual(failureCalls, [
    ["install", "--ignore-scripts", "--prefer-offline"],
  ]);

  assert.throws(
    () =>
      installIsolatedDependencies("/tmp/isolated", () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawn ENOENT"),
      })),
    /spawn ENOENT/,
  );
});

void test("resolveTargetRuntimes derives distinct versions and parseTagNames handles CRLF git output", () => {
  assert.deepEqual(
    resolveTargetRuntimes(undefined, {
      enginesNode: ">=24.0.0",
      readWorkspaceRuntime: () => "26.14.0\r\n",
    }),
    ["24.0.0", "26.14.0"],
  );
  assert.deepEqual(
    resolveTargetRuntimes("24.0.0", {
      enginesNode: ">=24.0.0",
      readWorkspaceRuntime: () => "26.14.0",
    }),
    ["24.0.0"],
  );
  assert.throws(
    () =>
      resolveTargetRuntimes("bad-version", {
        enginesNode: ">=24.0.0",
        readWorkspaceRuntime: () => "26.14.0",
      }),
    /Invalid --node-version/,
  );
  assert.deepEqual(
    parseTagNames("@boringparts/cli-contract@0.7.2\r\nv0.7.2\r\n"),
    new Set(["@boringparts/cli-contract@0.7.2", "v0.7.2"]),
  );
});
