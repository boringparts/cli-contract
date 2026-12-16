import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import {
  isVeruleSupportedHost,
  runVerule,
  type RunVeruleSpawn,
} from "./run-verule.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

void test("isVeruleSupportedHost only accepts linux/x64", () => {
  assert.equal(isVeruleSupportedHost("linux", "x64"), true);
  assert.equal(isVeruleSupportedHost("darwin", "arm64"), false);
  assert.equal(isVeruleSupportedHost("darwin", "x64"), false);
  assert.equal(isVeruleSupportedHost("win32", "x64"), false);
  assert.equal(isVeruleSupportedHost("linux", "arm64"), false);
});

void test("runVerule skips unsupported hosts without spawning and reports tssae@0.2.3 limitation", () => {
  for (const host of [
    { platform: "darwin", arch: "arm64" },
    { platform: "win32", arch: "x64" },
  ] as const) {
    const reports: string[] = [];
    let spawnCalled = false;
    const status = runVerule({
      platform: host.platform,
      arch: host.arch,
      spawn: () => {
        spawnCalled = true;
        return { status: 0, signal: null };
      },
      report: (message) => {
        reports.push(message);
      },
    });

    assert.equal(status, 0);
    assert.equal(spawnCalled, false);
    assert.equal(reports.length, 1);
    assert.match(reports[0] ?? "", /tssae@0\.2\.3/);
    assert.match(reports[0] ?? "", /linux-x64/);
    assert.match(reports[0] ?? "", new RegExp(`${host.platform}/${host.arch}`));
  }
});

void test("runVerule invokes @boringparts/verule dist/cli.js check on linux/x64 and propagates status, signals, and errors", () => {
  const expectedCli = resolve(
    repositoryRoot,
    "node_modules/@boringparts/verule/dist/cli.js",
  );
  const invocations: Array<{
    readonly command: string;
    readonly args: readonly string[];
    readonly options: Parameters<RunVeruleSpawn>[2];
  }> = [];

  const exitSuccess = runVerule({
    cwd: repositoryRoot,
    platform: "linux",
    arch: "x64",
    args: ["--format", "json"],
    execPath: "/custom/node",
    spawn: (command, args, options) => {
      invocations.push({ command, args: [...args], options });
      return { status: 0, signal: null };
    },
  });

  assert.equal(exitSuccess, 0);
  assert.deepEqual(invocations, [
    {
      command: "/custom/node",
      args: [expectedCli, "check", "--format", "json"],
      options: {
        cwd: repositoryRoot,
        stdio: "inherit",
        shell: false,
      },
    },
  ]);

  const exitFailure = runVerule({
    cwd: repositoryRoot,
    platform: "linux",
    arch: "x64",
    spawn: () => ({ status: 2, signal: null }),
  });
  assert.equal(exitFailure, 2);

  const signalReports: string[] = [];
  const exitSignal = runVerule({
    cwd: repositoryRoot,
    platform: "linux",
    arch: "x64",
    spawn: () => ({ status: null, signal: "SIGTERM" }),
    report: (message) => {
      signalReports.push(message);
    },
  });
  assert.equal(exitSignal, 1);
  assert.equal(signalReports.length, 1);
  assert.match(signalReports[0] ?? "", /SIGTERM/);

  assert.throws(
    () =>
      runVerule({
        cwd: repositoryRoot,
        platform: "linux",
        arch: "x64",
        spawn: () => ({
          status: null,
          signal: null,
          error: new Error("spawn ENOENT"),
        }),
      }),
    /spawn ENOENT/,
  );
});
