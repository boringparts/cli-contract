import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  buildIsolatedEnv,
  commandLookupStatement,
  probePlatformRequiredShells,
  probeRequiredShell,
  requiredShellsForPlatform,
  resolveNpmCliScript,
  resolveShellInvocation,
  runInstalledCommandCli,
  verifyCommandResolution,
} from "./installed-command.ts";

function createWritableBuffer() {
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
    output: () => text,
  };
}

void test("buildIsolatedEnv prepends directories to PATH on POSIX and strips BASH_ENV/ENV without mutating baseEnv", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/tester",
    BASH_ENV: "/tmp/malicious-bash-env.sh",
    ENV: "/tmp/malicious-sh-env.sh",
  };

  const isolated = buildIsolatedEnv(
    ["/tmp/launcher/node_modules/.bin", "/tmp/node-24/bin"],
    {
      baseEnv,
      platform: "linux",
      extraEnv: {
        CLI_TEST: "1",
        HOME: undefined,
      },
    },
  );

  assert.equal(
    isolated.PATH,
    "/tmp/launcher/node_modules/.bin:/tmp/node-24/bin:/usr/local/bin:/usr/bin",
  );
  assert.equal(isolated.CLI_TEST, "1");
  assert.equal(Object.hasOwn(isolated, "HOME"), false);
  assert.equal(Object.hasOwn(isolated, "BASH_ENV"), false);
  assert.equal(Object.hasOwn(isolated, "ENV"), false);
  assert.equal(baseEnv.PATH, "/usr/local/bin:/usr/bin");
  assert.equal(baseEnv.HOME, "/home/tester");
  assert.equal(baseEnv.BASH_ENV, "/tmp/malicious-bash-env.sh");
  assert.equal(baseEnv.ENV, "/tmp/malicious-sh-env.sh");
});

void test("buildIsolatedEnv normalizes Windows Path and PATH into a single key with semicolon delimiter and strips shell hooks", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    Path: "C:\\Windows\\System32",
    PATH: "C:\\Tools",
    SystemRoot: "C:\\Windows",
    bash_env: "C:\\temp\\bash-env.sh",
    Env: "C:\\temp\\sh-env.sh",
  };

  const isolated = buildIsolatedEnv(
    ["C:\\temp\\launcher\\node_modules\\.bin", "C:\\temp\\node-24"],
    {
      baseEnv,
      platform: "win32",
    },
  );

  const pathKeys = Object.keys(isolated).filter(
    (key) => key.toUpperCase() === "PATH",
  );
  assert.deepEqual(pathKeys, ["Path"]);
  assert.equal(
    isolated.Path,
    "C:\\temp\\launcher\\node_modules\\.bin;C:\\temp\\node-24;C:\\Windows\\System32;C:\\Tools",
  );
  assert.equal(isolated.SystemRoot, "C:\\Windows");
  assert.equal(Object.hasOwn(isolated, "bash_env"), false);
  assert.equal(Object.hasOwn(isolated, "Env"), false);
});

function mapVirtualPosixRealpath(targetPath: string): string {
  const canonical = targetPath.startsWith("/var/")
    ? `/private${targetPath}`
    : targetPath;
  if (canonical === "/private/var/tmp/launcher/node_modules/.bin/user") {
    return "/private/var/tmp/project/dist/main.js";
  }
  if (canonical === "/private/var/tmp/global-bin/user") {
    return "/private/var/tmp/other/main.js";
  }
  if (canonical === "/private/var/tmp/global-bin/user-alias") {
    return "/private/var/tmp/project/dist/main.js";
  }
  return canonical;
}

void test("verifyCommandResolution validates POSIX symlink logic with injectable realpath across symlinked temp roots", () => {
  const expectedLauncherPath = "/var/tmp/launcher/node_modules/.bin/user";
  const expectedEntryPath = "/var/tmp/project/dist/main.js";

  const verified = verifyCommandResolution({
    commandName: "user",
    resolvedPath: "/private/var/tmp/launcher/node_modules/.bin/user",
    expectedLauncherPath,
    expectedEntryPath,
    platform: "linux",
    realpath: mapVirtualPosixRealpath,
  });
  assert.equal(verified.resolvedEntry, "/private/var/tmp/project/dist/main.js");

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: "",
        expectedLauncherPath,
        expectedEntryPath,
        platform: "linux",
        realpath: mapVirtualPosixRealpath,
      }),
    /not found/i,
  );

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: "/var/tmp/global-bin/user",
        expectedLauncherPath,
        expectedEntryPath,
        platform: "linux",
        realpath: mapVirtualPosixRealpath,
      }),
    /expected|mismatch/i,
  );

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: "/var/tmp/global-bin/user-alias",
        expectedLauncherPath,
        expectedEntryPath,
        platform: "linux",
        realpath: mapVirtualPosixRealpath,
      }),
    /expected|mismatch/i,
  );
});

void test("verifyCommandResolution normalizes real OS symlink or junction temp paths via realpathSync.native", async (t) => {
  const scratchRoot = await mkdtemp(
    resolve(tmpdir(), "installed-cmd-resolve-"),
  );
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const realBase = resolve(scratchRoot, "real-base");
  const linkBase = resolve(scratchRoot, "link-base");
  await mkdir(realBase, { recursive: true });
  await symlink(
    realBase,
    linkBase,
    process.platform === "win32" ? "junction" : "dir",
  );

  const projectDir = resolve(linkBase, "project");
  const entryPath = resolve(projectDir, "dist/main.js");
  const otherEntryPath = resolve(linkBase, "other/main.js");
  const binDir = resolve(linkBase, "launcher/node_modules/.bin");
  const globalBinDir = resolve(linkBase, "global-bin");
  await mkdir(resolve(projectDir, "dist"), { recursive: true });
  await mkdir(resolve(linkBase, "other"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(globalBinDir, { recursive: true });
  await writeFile(entryPath, "#!/usr/bin/env node\n");
  await writeFile(otherEntryPath, "#!/usr/bin/env node\n");

  const realEntryPath = realpathSync.native(entryPath);

  if (process.platform === "win32") {
    const expectedLauncherPath = resolve(binDir, "user.ps1");
    await writeFile(expectedLauncherPath, "& node dist/main.js @args\r\n");
    const competingCmd = resolve(binDir, "user.cmd");
    await writeFile(competingCmd, "@echo off\r\n");
    const globalPs1 = resolve(globalBinDir, "user.ps1");
    await writeFile(globalPs1, "exit 99\r\n");

    const verified = verifyCommandResolution({
      commandName: "user",
      resolvedPath: expectedLauncherPath,
      expectedLauncherPath,
      expectedEntryPath: entryPath,
      platform: "win32",
    });
    assert.equal(
      verified.resolvedLauncher,
      realpathSync.native(expectedLauncherPath),
    );
    assert.equal(verified.resolvedEntry, realEntryPath);

    assert.throws(
      () =>
        verifyCommandResolution({
          commandName: "user",
          resolvedPath: competingCmd,
          expectedLauncherPath,
          expectedEntryPath: entryPath,
          platform: "win32",
        }),
      /expected|mismatch/i,
    );
    assert.throws(
      () =>
        verifyCommandResolution({
          commandName: "user",
          resolvedPath: globalPs1,
          expectedLauncherPath,
          expectedEntryPath: entryPath,
          platform: "win32",
        }),
      /expected|mismatch/i,
    );
    return;
  }

  const expectedLauncherPath = resolve(binDir, "user");
  await symlink(entryPath, expectedLauncherPath);

  const competingLauncher = resolve(globalBinDir, "user");
  await symlink(otherEntryPath, competingLauncher);

  const competingSameTarget = resolve(globalBinDir, "user-alias");
  await symlink(entryPath, competingSameTarget);

  const verified = verifyCommandResolution({
    commandName: "user",
    resolvedPath: expectedLauncherPath,
    expectedLauncherPath,
    expectedEntryPath: entryPath,
    platform: process.platform,
  });
  assert.equal(verified.resolvedEntry, realEntryPath);

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: competingLauncher,
        expectedLauncherPath,
        expectedEntryPath: entryPath,
        platform: process.platform,
      }),
    /expected|mismatch/i,
  );
  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: competingSameTarget,
        expectedLauncherPath,
        expectedEntryPath: entryPath,
        platform: process.platform,
      }),
    /expected|mismatch/i,
  );
});

void test("verifyCommandResolution enforces Windows .ps1 launcher path case-insensitively and rejects .cmd or global paths", () => {
  const expectedLauncher = "C:\\Temp\\launcher\\node_modules\\.bin\\user.ps1";
  const expectedEntry = "C:\\Temp\\project\\dist\\main.js";
  const identityRealpath = (targetPath: string) => targetPath;

  const verified = verifyCommandResolution({
    commandName: "user",
    resolvedPath: "c:\\temp\\launcher\\node_modules\\.bin\\User.PS1",
    expectedLauncherPath: expectedLauncher,
    expectedEntryPath: expectedEntry,
    platform: "win32",
    realpath: identityRealpath,
  });
  assert.equal(
    verified.resolvedLauncher,
    "c:\\temp\\launcher\\node_modules\\.bin\\User.PS1",
  );
  assert.equal(verified.resolvedEntry, expectedEntry);

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: "C:\\Temp\\launcher\\node_modules\\.bin\\user.cmd",
        expectedLauncherPath: expectedLauncher,
        expectedEntryPath: expectedEntry,
        platform: "win32",
        realpath: identityRealpath,
      }),
    /\.ps1|mismatch|expected/i,
  );

  assert.throws(
    () =>
      verifyCommandResolution({
        commandName: "user",
        resolvedPath: "C:\\Program Files\\nodejs\\user.ps1",
        expectedLauncherPath: expectedLauncher,
        expectedEntryPath: expectedEntry,
        platform: "win32",
        realpath: identityRealpath,
      }),
    /mismatch|expected/i,
  );
});

void test("resolveShellInvocation, commandLookupStatement, and probeRequiredShell isolate shells and enforce requirements", () => {
  assert.deepEqual(resolveShellInvocation("sh", "user --help"), {
    executable: "sh",
    args: ["-c", "user --help"],
  });
  assert.deepEqual(resolveShellInvocation("bash", "user --help"), {
    executable: "bash",
    args: ["--noprofile", "--norc", "-c", "user --help"],
  });
  assert.deepEqual(resolveShellInvocation("zsh", "user --help"), {
    executable: "zsh",
    args: ["-d", "-f", "-c", "user --help"],
  });
  const pwshInvocation = resolveShellInvocation("pwsh", "user --help");
  assert.equal(pwshInvocation.executable, "pwsh");
  assert.deepEqual(pwshInvocation.args.slice(0, 6), [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
  ]);
  assert.equal(pwshInvocation.args.length, 7);
  const encodedPayload = pwshInvocation.args[6];
  assert.ok(encodedPayload !== undefined);
  const decodedScript = Buffer.from(encodedPayload, "base64").toString(
    "utf16le",
  );
  assert.deepEqual(decodedScript.split("\n"), [
    "$LASTEXITCODE = $null",
    "user --help",
    "$__cliContractOk = $?",
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "if (-not $__cliContractOk) { exit 1 }",
    "exit 0",
  ]);

  assert.equal(commandLookupStatement("sh", "user"), "command -v 'user'");
  assert.equal(commandLookupStatement("bash", "user"), "command -v 'user'");
  assert.equal(
    commandLookupStatement("zsh", "O'Tool"),
    "command -v 'O'\\''Tool'",
  );
  assert.equal(
    commandLookupStatement("pwsh", "user"),
    "(Get-Command 'user' -ErrorAction Stop).Source",
  );
  assert.equal(
    commandLookupStatement("pwsh", "O'Tool"),
    "(Get-Command 'O''Tool' -ErrorAction Stop).Source",
  );

  const pwshOk = probeRequiredShell(
    "pwsh",
    {},
    {
      runProcess: () => ({
        status: 0,
        signal: null,
        stdout: "7.6.0\r\n",
        stderr: "",
      }),
    },
  );
  assert.equal(pwshOk.version, "7.6.0");

  for (const badVersion of ["7.5.1\r\n", "5.1.19041.1\r\n", ""]) {
    assert.throws(
      () =>
        probeRequiredShell(
          "pwsh",
          {},
          {
            runProcess: () => ({
              status: 0,
              signal: null,
              stdout: badVersion,
              stderr: "",
            }),
          },
        ),
      /7\.6/,
    );
  }

  assert.throws(
    () =>
      probeRequiredShell(
        "pwsh",
        {},
        {
          runProcess: () => ({
            status: null,
            signal: null,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("spawn pwsh ENOENT"), {
              code: "ENOENT",
            }),
          }),
        },
      ),
    /missing|pwsh/i,
  );

  assert.throws(
    () =>
      probeRequiredShell(
        "sh",
        {},
        {
          runProcess: () => ({
            status: null,
            signal: null,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("spawn sh ENOENT"), {
              code: "ENOENT",
            }),
          }),
        },
      ),
    /missing|sh/i,
  );
});

void test("resolveNpmCliScript locates npm-cli.js for POSIX symlinks and Windows npm.cmd layouts and fails when npm is missing", () => {
  const posixFiles = new Set([
    "/usr/local/bin/npm",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  ]);
  const posixResolved = resolveNpmCliScript({
    platform: "linux",
    env: { PATH: "/usr/local/bin:/usr/bin" },
    exists: (p) => posixFiles.has(p),
    realpath: (p) =>
      p === "/usr/local/bin/npm"
        ? "/usr/local/lib/node_modules/npm/bin/npm-cli.js"
        : p,
  });
  assert.equal(
    posixResolved.npmCliScript,
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  );

  const winFiles = new Set([
    "C:\\Program Files\\nodejs\\npm.cmd",
    "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
  ]);
  const winResolved = resolveNpmCliScript({
    platform: "win32",
    env: { Path: "C:\\Program Files\\nodejs" },
    exists: (p) => winFiles.has(p),
    realpath: (p) => p,
  });
  assert.equal(
    winResolved.npmCliScript,
    "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
  );

  assert.throws(
    () =>
      resolveNpmCliScript({
        platform: "linux",
        env: { PATH: "/empty/bin" },
        exists: () => false,
        realpath: (p) => p,
      }),
    /npm/i,
  );
});

void test("requiredShellsForPlatform and probePlatformRequiredShells require every platform shell without substitution", () => {
  assert.deepEqual(requiredShellsForPlatform("linux"), ["sh", "bash"]);
  assert.deepEqual(requiredShellsForPlatform("darwin"), ["sh", "bash", "zsh"]);
  assert.deepEqual(requiredShellsForPlatform("win32"), ["pwsh"]);
  assert.throws(
    () => requiredShellsForPlatform("freebsd"),
    /Unsupported platform/i,
  );

  const linuxProbed = probePlatformRequiredShells(
    "linux",
    {},
    {
      runProcess(command) {
        if (command === "sh") {
          return { status: 0, signal: null, stdout: "/bin/sh\n", stderr: "" };
        }
        return {
          status: 0,
          signal: null,
          stdout: "GNU bash, version 5.2.15\n",
          stderr: "",
        };
      },
      realpath: (targetPath) =>
        targetPath === "/bin/sh" ? "/bin/dash" : targetPath,
    },
  );
  assert.deepEqual(linuxProbed, [
    { shell: "sh", version: "/bin/sh -> /bin/dash" },
    { shell: "bash", version: "GNU bash, version 5.2.15" },
  ]);

  assert.throws(
    () =>
      probePlatformRequiredShells(
        "darwin",
        {},
        {
          runProcess(command) {
            if (command === "zsh") {
              return {
                status: null,
                signal: null,
                stdout: "",
                stderr: "",
                error: Object.assign(new Error("spawn zsh ENOENT"), {
                  code: "ENOENT",
                }),
              };
            }
            return {
              status: 0,
              signal: null,
              stdout: command === "sh" ? "/bin/sh\n" : "bash 5.2\n",
              stderr: "",
            };
          },
          realpath: (targetPath) => targetPath,
        },
      ),
    /Required shell "zsh" is missing/i,
  );

  assert.throws(
    () =>
      probePlatformRequiredShells(
        "win32",
        {},
        {
          runProcess: () => ({
            status: 0,
            signal: null,
            stdout: "7.5.2\r\n",
            stderr: "",
          }),
        },
      ),
    /7\.6/,
  );
});

void test("runInstalledCommandCli handles --report-shells JSON output, missing shell failure, and usage errors", () => {
  const okOut = createWritableBuffer();
  const okErr = createWritableBuffer();
  const exitOk = runInstalledCommandCli(["--report-shells"], {
    stdout: okOut.stream,
    stderr: okErr.stream,
    platform: "linux",
    env: {},
    probeOptions: {
      runProcess(command) {
        if (command === "sh") {
          return { status: 0, signal: null, stdout: "/bin/sh\n", stderr: "" };
        }
        return {
          status: 0,
          signal: null,
          stdout: "GNU bash, version 5.2.15\n",
          stderr: "",
        };
      },
      realpath: (targetPath) => targetPath,
    },
  });
  assert.equal(exitOk, 0);
  assert.equal(okErr.output(), "");
  const parsed: unknown = JSON.parse(okOut.output());
  assert.ok(
    typeof parsed === "object" && parsed !== null && "shells" in parsed,
  );
  assert.deepEqual(parsed.shells, [
    { shell: "sh", version: "/bin/sh" },
    { shell: "bash", version: "GNU bash, version 5.2.15" },
  ]);

  const badOut = createWritableBuffer();
  const badErr = createWritableBuffer();
  const exitBad = runInstalledCommandCli(["--unknown"], {
    stdout: badOut.stream,
    stderr: badErr.stream,
  });
  assert.equal(exitBad, 2);
  assert.match(badErr.output(), /--report-shells/);

  const missingShellOut = createWritableBuffer();
  const missingShellErr = createWritableBuffer();
  const exitMissing = runInstalledCommandCli(["--report-shells"], {
    stdout: missingShellOut.stream,
    stderr: missingShellErr.stream,
    platform: "win32",
    env: {},
    probeOptions: {
      runProcess: () => ({
        status: null,
        signal: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawn pwsh ENOENT"), {
          code: "ENOENT",
        }),
      }),
    },
  });
  assert.equal(exitMissing, 1);
  assert.match(missingShellErr.output(), /pwsh/i);
});
