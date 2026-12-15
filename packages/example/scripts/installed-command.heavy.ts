import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  buildIsolatedEnv,
  commandLookupStatement,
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

void test("withInstalledExampleCommand creates an isolated launcher without devEngines, shadows competing PATH entries, and cleans up on success", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "installed-cmd-with-"));
  let capturedLauncherDir = "";
  try {
    const project = await createMinimalExampleProject(root);
    const competingDir = resolve(root, "competing-bin");
    await mkdir(competingDir, { recursive: true });
    if (process.platform === "win32") {
      await writeFile(
        resolve(competingDir, "user.ps1"),
        "Write-Error 'competing ps1'\r\nexit 99\r\n",
      );
      await writeFile(
        resolve(competingDir, "user.cmd"),
        "@echo off\r\necho competing cmd\r\nexit /b 99\r\n",
      );
    } else {
      const competingUser = resolve(competingDir, "user");
      await writeFile(competingUser, "#!/bin/sh\necho competing\nexit 99\n");
      await chmod(competingUser, 0o755);
    }

    const startupBaitScript = resolve(root, "hijack-path.sh");
    await writeFile(
      startupBaitScript,
      `export PATH="${competingDir}:$PATH"\n`,
      "utf8",
    );

    const baseEnv = buildIsolatedEnv([competingDir], {
      baseEnv: {
        ...process.env,
        BASH_ENV: startupBaitScript,
        ENV: startupBaitScript,
      },
    });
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

        for (const required of launcher.requiredShells) {
          const lookupQuery = commandLookupStatement(
            required.shell,
            launcher.commandName,
          );
          const resolved = launcher.runInShell(lookupQuery, {
            shell: required.shell,
          });
          assert.equal(resolved.status, 0, resolved.stderr);
          verifyCommandResolution({
            commandName: launcher.commandName,
            resolvedPath: resolved.stdout.trim(),
            expectedLauncherPath: launcher.expectedLauncherPath,
            expectedEntryPath: launcher.entryPath,
            platform: launcher.platform,
          });

          const helpResult = launcher.runInShell("user --help", {
            shell: required.shell,
          });
          assert.equal(helpResult.status, 0, helpResult.stderr);
          assert.match(helpResult.stdout, /Usage/);
        }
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
