import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  buildIsolatedEnv,
  probePlatformRequiredShells,
  probeRequiredShell,
  requiredShellsForPlatform,
  resolveNpmCliScript,
  resolveShellInvocation,
  verifyCommandResolution,
  verifyControlledExampleShellRoundTrip,
  verifyInstalledExampleCommand,
  withInstalledExampleCommand,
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

async function createMinimalExampleProject(
  root: string,
  options: {
    readonly includeBin?: boolean;
    readonly mainSource?: string;
  } = {},
): Promise<string> {
  const project = resolve(root, "project");
  await mkdir(resolve(project, "dist"), { recursive: true });
  await writeFile(
    resolve(project, "package.json"),
    `${JSON.stringify({
      name: "@cli-contract/example",
      private: true,
      type: "module",
      ...(options.includeBin === false
        ? {}
        : { bin: { user: "./dist/main.js" } }),
    })}\n`,
  );
  await writeFile(
    resolve(project, "dist/main.js"),
    options.mainSource ??
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("Usage\\n  user <command>\\nCommands\\n  get\\n  logs\\n  validate\\n");
} else if (args[0] === "get" && args[1] === "--help") {
  process.stdout.write("Usage\\n  user get [--output <mode>] <id>\\n\\nExamples\\n  user get '--' alice\\n  user get '--output=structured' '--' alice\\n");
} else if (args[0] === "get" && args[1] === "--" && args[2] === "alice") {
  process.stdout.write("User profile\\nAlice\\n");
} else if (args[0] === "get" && args[1] === "alice") {
  process.stdout.write("User profile\\nAlice\\n");
} else if (args[0] === "get" && args[1] === "--output=structured" && args[2] === "--" && args[3] === "alice") {
  process.stdout.write('{"schemaVersion":"3","command":"lookup","outputMode":"structured","kind":"data","variant":"found","data":{"name":"Alice"}}\\n');
} else if (args[0] === "get" && args[1] === "--" && args[2] === "bob") {
  process.stderr.write("User bob not found\\n\\nCheck the user identifier\\n");
  process.exitCode = 1;
} else if (args[0] === "get" && args[1] === "--output=structured" && args[2] === "--" && args[3] === "bob") {
  process.stderr.write('{"schemaVersion":"3","command":"lookup","outputMode":"structured","kind":"failure","variant":"notFound","data":{"id":"bob"}}\\n');
  process.exitCode = 1;
} else {
  process.exitCode = 64;
}
`,
  );
  return project;
}

void test("buildIsolatedEnv prepends directories to PATH on POSIX without mutating baseEnv", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/tester",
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
  assert.equal(baseEnv.PATH, "/usr/local/bin:/usr/bin");
  assert.equal(baseEnv.HOME, "/home/tester");
});

void test("buildIsolatedEnv normalizes Windows Path and PATH into a single key with semicolon delimiter", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    Path: "C:\\Windows\\System32",
    PATH: "C:\\Tools",
    SystemRoot: "C:\\Windows",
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
});

void test("verifyCommandResolution accepts expected POSIX symlink and rejects competing entries", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-resolve-"));
  try {
    const projectDir = resolve(root, "project");
    const entryPath = resolve(projectDir, "dist/main.js");
    const otherEntryPath = resolve(root, "other/main.js");
    const binDir = resolve(root, "launcher/node_modules/.bin");
    const globalBinDir = resolve(root, "global-bin");
    await mkdir(resolve(projectDir, "dist"), { recursive: true });
    await mkdir(resolve(root, "other"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(globalBinDir, { recursive: true });
    await writeFile(entryPath, "#!/usr/bin/env node\n");
    await writeFile(otherEntryPath, "#!/usr/bin/env node\n");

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
      platform: "linux",
    });
    assert.equal(verified.resolvedEntry, entryPath);

    assert.throws(
      () =>
        verifyCommandResolution({
          commandName: "user",
          resolvedPath: "",
          expectedLauncherPath,
          expectedEntryPath: entryPath,
          platform: "linux",
        }),
      /not found/i,
    );

    assert.throws(
      () =>
        verifyCommandResolution({
          commandName: "user",
          resolvedPath: competingLauncher,
          expectedLauncherPath,
          expectedEntryPath: entryPath,
          platform: "linux",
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
          platform: "linux",
        }),
      /expected|mismatch/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

void test("resolveShellInvocation and probeRequiredShell handle POSIX sh and Windows PowerShell 7.6 requirements", () => {
  assert.deepEqual(resolveShellInvocation("sh", "user --help"), {
    executable: "sh",
    args: ["-c", "user --help"],
  });
  assert.deepEqual(resolveShellInvocation("pwsh", "user --help"), {
    executable: "pwsh",
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "user --help",
    ],
  });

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

void test("withInstalledExampleCommand creates an isolated launcher without devEngines, shadows competing PATH entries, and cleans up on success", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-with-"));
  let capturedLauncherDir = "";
  try {
    const project = await createMinimalExampleProject(root);
    const competingDir = resolve(root, "competing-bin");
    await mkdir(competingDir, { recursive: true });
    const competingUser = resolve(competingDir, "user");
    await writeFile(competingUser, "#!/bin/sh\necho competing\nexit 99\n");
    await chmod(competingUser, 0o755);

    const baseEnv = buildIsolatedEnv([competingDir]);
    await withInstalledExampleCommand(
      {
        project,
        runtimeVersion: process.versions.node,
        targetNodeExecPath: process.execPath,
        tempRoot: root,
        baseEnv,
      },
      async (launcher) => {
        capturedLauncherDir = launcher.launcherDir;
        assert.equal(existsSync(launcher.launcherDir), true);
        assert.equal(existsSync(launcher.expectedLauncherPath), true);

        const launcherManifest: unknown = JSON.parse(
          await readFile(resolve(launcher.launcherDir, "package.json"), "utf8"),
        );
        assert.equal(
          typeof launcherManifest === "object" &&
            launcherManifest !== null &&
            Object.hasOwn(launcherManifest, "devEngines"),
          false,
        );

        const resolved = launcher.runInShell("command -v user");
        assert.equal(resolved.status, 0);
        verifyCommandResolution({
          commandName: launcher.commandName,
          resolvedPath: resolved.stdout.trim(),
          expectedLauncherPath: launcher.expectedLauncherPath,
          expectedEntryPath: launcher.entryPath,
          platform: launcher.platform,
        });
      },
    );

    assert.notEqual(capturedLauncherDir, "");
    assert.equal(existsSync(capturedLauncherDir), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("withInstalledExampleCommand reports diagnostics before cleaning up launcherDir when verification fails", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-fail-"));
  let capturedLauncherDir = "";
  const stderr = createWritableBuffer();
  try {
    const project = await createMinimalExampleProject(root);
    await assert.rejects(
      withInstalledExampleCommand(
        {
          project,
          runtimeVersion: process.versions.node,
          targetNodeExecPath: process.execPath,
          tempRoot: root,
          stderr: stderr.stream,
        },
        async (launcher) => {
          capturedLauncherDir = launcher.launcherDir;
          launcher.runInShell("user --help");
          throw new Error("expected vs actual mismatch in test");
        },
      ),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /expected vs actual mismatch in test/);
        assert.match(error.message, new RegExp(process.versions.node));
        assert.match(error.message, new RegExp(process.platform));
        return true;
      },
    );

    assert.notEqual(capturedLauncherDir, "");
    assert.equal(existsSync(capturedLauncherDir), false);
    assert.match(stderr.output(), /entryPath=/);
    assert.match(stderr.output(), /targetNodeVersion=/);
    assert.match(stderr.output(), /shell=/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("withInstalledExampleCommand fails and cleans up when project package.json omits bin", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-nobin-"));
  const stderr = createWritableBuffer();
  try {
    const project = await createMinimalExampleProject(root, {
      includeBin: false,
    });
    await assert.rejects(
      withInstalledExampleCommand(
        {
          project,
          runtimeVersion: process.versions.node,
          targetNodeExecPath: process.execPath,
          tempRoot: root,
          stderr: stderr.stream,
        },
        async () => {
          throw new Error("should not reach callback without bin");
        },
      ),
      /bin/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("verifyInstalledExampleCommand validates help and business invocations and rejects wrong command output or node version", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-verify-"));
  const stderr = createWritableBuffer();
  try {
    const project = await createMinimalExampleProject(root);
    await verifyInstalledExampleCommand({
      project,
      runtimeVersion: process.versions.node,
      targetNodeExecPath: process.execPath,
      tempRoot: root,
      stderr: stderr.stream,
    });

    const brokenRoot = resolve(root, "broken");
    await mkdir(brokenRoot, { recursive: true });
    const brokenProject = await createMinimalExampleProject(brokenRoot, {
      mainSource: `#!/usr/bin/env node\nprocess.exitCode = 2;\n`,
    });
    await assert.rejects(
      verifyInstalledExampleCommand({
        project: brokenProject,
        runtimeVersion: process.versions.node,
        targetNodeExecPath: process.execPath,
        tempRoot: root,
        stderr: stderr.stream,
      }),
      /expected status 0, got 2/i,
    );

    await assert.rejects(
      verifyInstalledExampleCommand({
        project,
        runtimeVersion: "99.99.99",
        targetNodeExecPath: process.execPath,
        tempRoot: root,
        stderr: stderr.stream,
      }),
      /targetNodeVersion=99\.99\.99.*mismatch/i,
    );

    const remaining = await readdir(root);
    assert.deepEqual(
      remaining.filter((entry) =>
        entry.startsWith("cli-contract-example-bin-"),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("requiredShellsForPlatform and probePlatformRequiredShells require every platform shell without substitution", () => {
  assert.deepEqual(requiredShellsForPlatform("linux"), ["sh", "bash"]);
  assert.deepEqual(requiredShellsForPlatform("darwin"), ["sh", "bash", "zsh"]);
  assert.deepEqual(requiredShellsForPlatform("win32"), ["pwsh"]);
  assert.throws(
    () => requiredShellsForPlatform("freebsd" as NodeJS.Platform),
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

void test("runInShell fails explicitly on command timeout and cleans up launcherDir", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-timeout-"));
  let capturedLauncherDir = "";
  const stderr = createWritableBuffer();
  try {
    const project = await createMinimalExampleProject(root);
    await assert.rejects(
      withInstalledExampleCommand(
        {
          project,
          runtimeVersion: process.versions.node,
          targetNodeExecPath: process.execPath,
          tempRoot: root,
          stderr: stderr.stream,
        },
        (launcher) => {
          capturedLauncherDir = launcher.launcherDir;
          const cmd =
            launcher.platform === "win32"
              ? "& node -e 'setTimeout(() => {}, 5000)'"
              : "node -e 'setTimeout(() => {}, 5000)'";
          launcher.runInShell(cmd, { timeoutMs: 150 });
        },
      ),
      /ETIMEDOUT|timed out|failed executing/i,
    );

    assert.notEqual(capturedLauncherDir, "");
    assert.equal(existsSync(capturedLauncherDir), false);
    assert.match(stderr.output(), /targetNodeVersion=/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("verifyInstalledExampleCommand detects a dropped -- even when stdout and exitCode match", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-drop-sep-"));
  const stderr = createWritableBuffer();
  try {
    const project = await createMinimalExampleProject(root, {
      mainSource: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("Usage\\n  user <command>\\nCommands\\n  get\\n  logs\\n  validate\\n");
} else if (args[0] === "get" && args[1] === "--help") {
  process.stdout.write("Usage\\n  user get [--output <mode>] <id>\\n\\nExamples\\n  user get alice\\n  user get '--output=structured' '--' alice\\n");
} else if ((args[0] === "get" && args[1] === "--" && args[2] === "alice") || (args[0] === "get" && args[1] === "alice")) {
  process.stdout.write("User profile\\nAlice\\n");
} else if (args[0] === "get" && args[1] === "--output=structured" && args[2] === "--" && args[3] === "alice") {
  process.stdout.write('{"schemaVersion":"3","command":"lookup","outputMode":"structured","kind":"data","variant":"found","data":{"name":"Alice"}}\\n');
} else if (args[0] === "get" && args[1] === "--" && args[2] === "bob") {
  process.stderr.write("User bob not found\\n\\nCheck the user identifier\\n");
  process.exitCode = 1;
} else if (args[0] === "get" && args[1] === "--output=structured" && args[2] === "--" && args[3] === "bob") {
  process.stderr.write('{"schemaVersion":"3","command":"lookup","outputMode":"structured","kind":"failure","variant":"notFound","data":{"id":"bob"}}\\n');
  process.exitCode = 1;
} else {
  process.exitCode = 64;
}
`,
    });

    await assert.rejects(
      verifyInstalledExampleCommand({
        project,
        runtimeVersion: process.versions.node,
        targetNodeExecPath: process.execPath,
        tempRoot: root,
        stderr: stderr.stream,
      }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /\["get","--","alice"\]/);
        assert.match(error.message, /\["get","alice"\]/);
        return true;
      },
    );
    assert.match(stderr.output(), /Captured argv mismatch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("verifyControlledExampleShellRoundTrip exercises boundary and fixed-seed examples through real npm bin launchers", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-controlled-"));
  const stderr = createWritableBuffer();
  try {
    const examplePackageRoot = resolve(import.meta.dirname, "..");
    await verifyControlledExampleShellRoundTrip({
      project: examplePackageRoot,
      runtimeVersion: process.versions.node,
      targetNodeExecPath: process.execPath,
      tempRoot: root,
      stderr: stderr.stream,
    });
    assert.match(stderr.output(), /Shell round-trip verified/);
    assert.match(stderr.output(), /0x5eed0901/);

    const remaining = await readdir(root);
    assert.deepEqual(
      remaining.filter(
        (entry) =>
          entry.startsWith("cli-contract-shell-probe-") ||
          entry.startsWith("cli-contract-example-bin-"),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
