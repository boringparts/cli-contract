import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  controlledBoundaryExamples,
  createArgvCaptureHarness,
  createGlobBaitDirectory,
  expectedProbeArgv,
  formatNodeOptionsWithPreload,
  generateFixedSeedProbeSamples,
  parseHelpExamplesSection,
  quotedRootBoundaryExamples,
  verifyCapturedInvocation,
  verifyHelpExamplesRoundTrip,
  writeControlledProbePackage,
  type ExpectedHelpExample,
  type ShellRoundTripLauncher,
} from "./shell-round-trip.ts";

void test("parseHelpExamplesSection extracts shared commands, shell groups, and JSON fallbacks including quoted separators", () => {
  const helpText = [
    "Look up a user",
    "",
    "Usage",
    "  user get [--output <mode>] <id>",
    "",
    "Examples",
    "  user get '--' alice",
    "  sh, Bash, Zsh",
    "    user get '--' 'O'\\''Ada'",
    "  PowerShell 7.6",
    "    user get '--' 'O''Ada'",
    "  sh, Bash, Zsh",
    "    user get '--' '--%'",
    "  PowerShell 7.6 · user · JSON",
    '    ["get","--","--%"]',
    '  "a · b" · JSON',
    '    ["get","--","line\\nbreak"]',
    '  sh, Bash, Zsh · "a · b" · JSON',
    '    ["get","--","tab\\tvalue"]',
    '  PowerShell 7.6 · "a · b" · JSON',
    '    ["get","--","tab\\tvalue"]',
    "",
    "Supplement",
    "  Extra details",
    "",
  ].join("\n");

  const parsed = parseHelpExamplesSection(helpText);
  assert.deepEqual(parsed, [
    {
      entries: [
        {
          kind: "command",
          shells: ["sh", "Bash", "Zsh", "PowerShell 7.6"],
          commandLine: "user get '--' alice",
        },
      ],
    },
    {
      entries: [
        {
          kind: "command",
          shells: ["sh", "Bash", "Zsh"],
          commandLine: "user get '--' 'O'\\''Ada'",
        },
        {
          kind: "command",
          shells: ["PowerShell 7.6"],
          commandLine: "user get '--' 'O''Ada'",
        },
      ],
    },
    {
      entries: [
        {
          kind: "command",
          shells: ["sh", "Bash", "Zsh"],
          commandLine: "user get '--' '--%'",
        },
        {
          kind: "json",
          shells: ["PowerShell 7.6"],
          rootName: "user",
          argv: ["get", "--", "--%"],
          arrayLine: '["get","--","--%"]',
        },
      ],
    },
    {
      entries: [
        {
          kind: "json",
          shells: ["sh", "Bash", "Zsh", "PowerShell 7.6"],
          rootName: "a · b",
          argv: ["get", "--", "line\nbreak"],
          arrayLine: '["get","--","line\\nbreak"]',
        },
      ],
    },
    {
      entries: [
        {
          kind: "json",
          shells: ["sh", "Bash", "Zsh"],
          rootName: "a · b",
          argv: ["get", "--", "tab\tvalue"],
          arrayLine: '["get","--","tab\\tvalue"]',
        },
        {
          kind: "json",
          shells: ["PowerShell 7.6"],
          rootName: "a · b",
          argv: ["get", "--", "tab\tvalue"],
          arrayLine: '["get","--","tab\\tvalue"]',
        },
      ],
    },
  ]);
});

void test("parseHelpExamplesSection rejects missing headings, incomplete shell coverage, and invalid JSON fallback arrays", () => {
  assert.throws(
    () => parseHelpExamplesSection("Usage\n  user --help\n"),
    /missing.*Examples/i,
  );

  assert.throws(
    () =>
      parseHelpExamplesSection(
        [
          "Usage",
          "  user",
          "",
          "Examples",
          "  sh, Bash",
          "    user get",
          "",
        ].join("\n"),
      ),
    /incomplete shell coverage/i,
  );

  assert.throws(
    () =>
      parseHelpExamplesSection(
        [
          "Usage",
          "  user",
          "",
          "Examples",
          "  user · JSON",
          '    {"bad":1}',
          "",
        ].join("\n"),
      ),
    /JSON array/i,
  );

  assert.throws(
    () =>
      parseHelpExamplesSection(
        ["Usage", "  user", "", "Examples", "    orphan line", ""].join("\n"),
      ),
    /indented|malformed/i,
  );
});

void test("formatNodeOptionsWithPreload escapes Windows backslashes and double quotes while preserving existing NODE_OPTIONS", () => {
  assert.equal(
    formatNodeOptionsWithPreload(
      'C:\\Users\\runner admin\\Temp\\sub "dir"\\capture-argv.cjs',
    ),
    '--require "C:\\\\Users\\\\runner admin\\\\Temp\\\\sub \\"dir\\"\\\\capture-argv.cjs"',
  );

  assert.equal(
    formatNodeOptionsWithPreload("C:\\temp\\capture-argv.cjs", "--no-warnings"),
    '--no-warnings --require "C:\\\\temp\\\\capture-argv.cjs"',
  );
});

void test("createArgvCaptureHarness captures entry and argv before entry runs and restores NODE_OPTIONS for child processes", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "shell-rt-capture-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const spacedCaptureDir = resolve(
    root,
    process.platform === "win32" ? "capture dir" : 'capture "quoted" dir',
  );
  await mkdir(spacedCaptureDir, { recursive: true });
  const harness = await createArgvCaptureHarness(spacedCaptureDir);

  const entryPath = resolve(root, "entry.mjs");
  await writeFile(
    entryPath,
    [
      'import { spawnSync } from "node:child_process";',
      "const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null, captureEnv: process.env.CLI_CONTRACT_CAPTURE_FILE ?? null }))'], { encoding: 'utf8' });",
      "if (child.status !== 0) process.exit(1);",
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), child: JSON.parse(child.stdout), captureInEntry: process.env.CLI_CONTRACT_CAPTURE_FILE ?? null, nodeOptionsInEntry: process.env.NODE_OPTIONS ?? null }));",
    ].join("\n"),
  );

  const prepared = harness.prepareRun({
    ...process.env,
    NODE_OPTIONS: "--no-warnings",
  });
  const argv = ["get", "--", "alice", ""];
  const result = spawnSync(process.execPath, [entryPath, ...argv], {
    env: { ...process.env, ...prepared.extraEnv },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);

  const captured = verifyCapturedInvocation({
    label: "spaced-capture",
    commandLine: "entry get '--' alice ''",
    shell: "sh",
    shellVersion: "test-sh",
    platform: process.platform,
    expectedRuntimeVersion: process.versions.node,
    expectedEntryPath: entryPath,
    expectedArgv: argv,
    expectedStatus: 0,
    captureFile: prepared.captureFile,
    result: {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    },
  });

  assert.equal(captured.resolvedEntry, realpathSync.native(entryPath));
  assert.equal(captured.nodeVersion, process.versions.node);
  assert.deepEqual(captured.argv, argv);
  const output = JSON.parse(result.stdout);
  assert.equal(output.captureInEntry, null);
  assert.equal(output.nodeOptionsInEntry, "--no-warnings");
  assert.equal(output.child.captureEnv, null);
  assert.equal(output.child.nodeOptions, "--no-warnings");
});

void test("verifyCapturedInvocation detects dropped -- counterexample despite identical stdout and exit code and rejects missing or mismatched captures", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "shell-rt-verify-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const entryPath = resolve(root, "main.js");
  await writeFile(entryPath, "// entry\n");
  const realEntry = realpathSync.native(entryPath);

  const droppedCapture = resolve(root, "dropped.json");
  await writeFile(
    droppedCapture,
    JSON.stringify({
      nodeVersion: process.versions.node,
      execPath: process.execPath,
      rawEntry: entryPath,
      resolvedEntry: realEntry,
      argv: ["get", "alice"],
    }),
  );

  assert.throws(
    () =>
      verifyCapturedInvocation({
        label: "dropped-separator",
        commandLine: "user get alice",
        shell: "sh",
        shellVersion: "sh-1.0",
        platform: process.platform,
        expectedRuntimeVersion: process.versions.node,
        expectedEntryPath: entryPath,
        expectedArgv: ["get", "--", "alice"],
        expectedStatus: 0,
        expectedStdout: "User profile\nAlice\n",
        expectedStderr: "",
        captureFile: droppedCapture,
        result: {
          status: 0,
          signal: null,
          stdout: "User profile\nAlice\n",
          stderr: "",
        },
        seed: 0x5eed0901,
        counterexample:
          'user get alice -> ["get","alice"] instead of ["get","--","alice"]',
      }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /\["get","--","alice"\]/);
      assert.match(error.message, /\["get","alice"\]/);
      assert.match(error.message, /0x5eed0901/);
      assert.match(error.message, /counterexample=/i);
      return true;
    },
  );

  assert.throws(
    () =>
      verifyCapturedInvocation({
        label: "missing-capture",
        commandLine: "user get '--' alice",
        shell: "bash",
        shellVersion: "5.2",
        platform: process.platform,
        expectedRuntimeVersion: process.versions.node,
        expectedEntryPath: entryPath,
        expectedArgv: ["get", "--", "alice"],
        expectedStatus: 0,
        captureFile: resolve(root, "does-not-exist.json"),
        result: { status: 0, signal: null, stdout: "", stderr: "" },
      }),
    /capture file.*missing/i,
  );

  const badVersionCapture = resolve(root, "bad-version.json");
  await writeFile(
    badVersionCapture,
    JSON.stringify({
      nodeVersion: "18.0.0",
      execPath: process.execPath,
      rawEntry: entryPath,
      resolvedEntry: realEntry,
      argv: ["get", "--", "alice"],
    }),
  );
  assert.throws(
    () =>
      verifyCapturedInvocation({
        label: "bad-node-version",
        commandLine: "user get '--' alice",
        shell: "bash",
        shellVersion: "5.2",
        platform: process.platform,
        expectedRuntimeVersion: process.versions.node,
        expectedEntryPath: entryPath,
        expectedArgv: ["get", "--", "alice"],
        expectedStatus: 0,
        captureFile: badVersionCapture,
        result: { status: 0, signal: null, stdout: "", stderr: "" },
      }),
    /Node\.js version mismatch/i,
  );

  const otherEntry = resolve(root, "other.js");
  await writeFile(otherEntry, "// other\n");
  const badEntryCapture = resolve(root, "bad-entry.json");
  await writeFile(
    badEntryCapture,
    JSON.stringify({
      nodeVersion: process.versions.node,
      execPath: process.execPath,
      rawEntry: otherEntry,
      resolvedEntry: realpathSync.native(otherEntry),
      argv: ["get", "--", "alice"],
    }),
  );
  assert.throws(
    () =>
      verifyCapturedInvocation({
        label: "bad-entry",
        commandLine: "user get '--' alice",
        shell: "bash",
        shellVersion: "5.2",
        platform: process.platform,
        expectedRuntimeVersion: process.versions.node,
        expectedEntryPath: entryPath,
        expectedArgv: ["get", "--", "alice"],
        expectedStatus: 0,
        captureFile: badEntryCapture,
        result: { status: 0, signal: null, stdout: "", stderr: "" },
      }),
    /entry.*mismatch/i,
  );
});

void test("verifyHelpExamplesRoundTrip executes applicable shells, skips executing JSON fallbacks, and catches dropped --", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "shell-rt-roundtrip-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const entryPath = resolve(root, "main.js");
  await writeFile(entryPath, "// entry\n");
  const realEntry = realpathSync.native(entryPath);
  const captureDir = resolve(root, "capture");
  const workDir = resolve(root, "bait");
  await mkdir(captureDir, { recursive: true });
  await createGlobBaitDirectory(workDir);
  assert.equal(existsSync(resolve(workDir, "bait.ts")), true);
  assert.equal(existsSync(resolve(workDir, "file1.txt")), true);
  assert.equal(existsSync(resolve(workDir, "a")), true);

  const harness = await createArgvCaptureHarness(captureDir);
  const calls: Array<{ shell: string; commandLine: string; preload: boolean }> =
    [];
  let dropSeparator = false;

  const fakeLauncher: ShellRoundTripLauncher = {
    commandName: "user",
    entryPath,
    runtimeVersion: process.versions.node,
    platform: "linux",
    env: { PATH: "/usr/bin" },
    runInShell(commandLine, options) {
      const shell = options?.shell ?? "sh";
      const captureFile = options?.extraEnv?.CLI_CONTRACT_CAPTURE_FILE;
      calls.push({
        shell,
        commandLine,
        preload: captureFile !== undefined,
      });

      if (commandLine === "user get --help") {
        return {
          shell,
          shellVersion: `${shell}-test`,
          status: 0,
          signal: null,
          stdout: [
            "Look up a user",
            "",
            "Examples",
            "  user get '--' alice",
            "  sh, Bash, Zsh",
            "    user get '--' '--%'",
            "  PowerShell 7.6 · user · JSON",
            '    ["get","--","--%"]',
            "  user · JSON",
            '    ["get","--","line\\nbreak"]',
            "",
          ].join("\n"),
          stderr: "",
        };
      }

      if (captureFile !== undefined) {
        const argv = commandLine.includes("'--%'")
          ? ["get", "--", "--%"]
          : dropSeparator
            ? ["get", "alice"]
            : ["get", "--", "alice"];
        spawnSync(
          process.execPath,
          [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ nodeVersion: process.versions.node, execPath: process.execPath, rawEntry: ${JSON.stringify(entryPath)}, resolvedEntry: ${JSON.stringify(realEntry)}, argv: ${JSON.stringify(argv)} }))`,
          ],
          { encoding: "utf8" },
        );
      }
      return {
        shell,
        shellVersion: `${shell}-test`,
        status: 0,
        signal: null,
        stdout: "User profile\nAlice\n",
        stderr: "",
      };
    },
  };

  const expectedExamples: readonly ExpectedHelpExample[] = [
    {
      label: "user-alice",
      expectedRootName: "user",
      expectedArgv: ["get", "--", "alice"],
      expectedStatus: 0,
      expectedStdout: "User profile\nAlice\n",
      expectedStderr: "",
    },
    {
      label: "user-ps-fallback",
      expectedRootName: "user",
      expectedArgv: ["get", "--", "--%"],
      expectedStatus: 0,
    },
    {
      label: "user-json-fallback",
      expectedRootName: "user",
      expectedArgv: ["get", "--", "line\nbreak"],
      expectedStatus: 0,
    },
  ];

  const summary = verifyHelpExamplesRoundTrip({
    launcher: fakeLauncher,
    requiredShells: ["sh", "bash"],
    helpCommandLine: "user get --help",
    expectedExamples,
    captureHarness: harness,
    workDir,
  });

  assert.equal(summary.executedCommandCount, 4);
  assert.equal(summary.verifiedJsonCount, 2);
  assert.deepEqual(
    calls.map((call) => [call.shell, call.commandLine, call.preload]),
    [
      ["sh", "user get --help", false],
      ["sh", "user get '--' alice", true],
      ["bash", "user get '--' alice", true],
      ["sh", "user get '--' '--%'", true],
      ["bash", "user get '--' '--%'", true],
    ],
  );

  dropSeparator = true;
  assert.throws(
    () =>
      verifyHelpExamplesRoundTrip({
        launcher: fakeLauncher,
        requiredShells: ["sh", "bash"],
        helpCommandLine: "user get --help",
        expectedExamples,
        captureHarness: harness,
        workDir,
      }),
    /\["get","--","alice"\].*\["get","alice"\]/,
  );
});

void test("controlledBoundaryExamples and fixed-seed samples cover required classes deterministically and write valid probe packages", async (t) => {
  const sampleA = generateFixedSeedProbeSamples(0x5eed0901, 6);
  const sampleB = generateFixedSeedProbeSamples(0x5eed0901, 6);
  assert.deepEqual(sampleA, sampleB);
  assert.equal(sampleA.length, 6);

  const allTokens = [...controlledBoundaryExamples, ...sampleA].flatMap(
    (sample) => expectedProbeArgv(sample),
  );
  assert.ok(allTokens.includes("--tag="));
  assert.ok(allTokens.includes("--"));
  assert.ok(allTokens.includes("--%"));
  assert.ok(allTokens.includes("~"));
  assert.ok(allTokens.includes("~/docs"));
  assert.ok(allTokens.includes("~\\docs"));
  assert.ok(allTokens.includes("C:\\Users\\Alice\\"));
  assert.ok(allTokens.includes("\\\\server\\share\\file.txt"));
  assert.ok(allTokens.includes("*.ts"));
  assert.ok(allTokens.includes("file?.txt"));
  assert.ok(allTokens.includes("👩‍💻"));
  assert.ok(allTokens.includes("--tag=line\nbreak"));
  assert.ok(allTokens.includes("esc\x1b[31m"));
  assert.ok(quotedRootBoundaryExamples.length >= 2);

  const root = await mkdtemp(resolve(tmpdir(), "shell-rt-probe-pkg-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const examplePackageRoot = resolve(import.meta.dirname, "..");
  const probeDir = resolve(root, "probe");
  await writeControlledProbePackage(
    probeDir,
    examplePackageRoot,
    controlledBoundaryExamples,
    quotedRootBoundaryExamples,
  );
  assert.equal(existsSync(resolve(probeDir, "package.json")), true);
  assert.equal(existsSync(resolve(probeDir, "bin/cli-probe.js")), true);
  assert.equal(existsSync(resolve(probeDir, "bin/123cli.js")), true);

  const probeHelp = spawnSync(
    process.execPath,
    [resolve(probeDir, "bin/cli-probe.js"), "--help"],
    { encoding: "utf8" },
  );
  assert.equal(probeHelp.status, 0, probeHelp.stderr);
  const parsed = parseHelpExamplesSection(probeHelp.stdout);
  assert.equal(parsed.length, controlledBoundaryExamples.length);

  // Verify resolution stays strictly inside an isolated consumer node_modules tree.
  const isolatedConsumer = resolve(root, "isolated-consumer");
  const corePkgDir = resolve(
    isolatedConsumer,
    "node_modules/@boringparts/cli-contract",
  );
  const zodPkgDir = resolve(isolatedConsumer, "node_modules/zod");
  await mkdir(resolve(corePkgDir, "dist"), { recursive: true });
  await mkdir(zodPkgDir, { recursive: true });
  await writeFile(
    resolve(isolatedConsumer, "package.json"),
    JSON.stringify({ name: "isolated-consumer", private: true }),
  );
  await writeFile(
    resolve(corePkgDir, "package.json"),
    JSON.stringify({
      name: "@boringparts/cli-contract",
      type: "module",
      exports: {
        ".": { default: "./dist/index.js" },
        "./node": { default: "./dist/node.js" },
        "./package.json": { default: "./package.json" },
      },
    }),
  );
  await writeFile(resolve(corePkgDir, "dist/index.js"), "export {};\n");
  await writeFile(resolve(corePkgDir, "dist/node.js"), "export {};\n");
  await writeFile(
    resolve(zodPkgDir, "package.json"),
    JSON.stringify({
      name: "zod",
      type: "module",
      exports: {
        ".": { import: "./index.js" },
        "./package.json": "./package.json",
      },
    }),
  );
  await writeFile(resolve(zodPkgDir, "index.js"), "export const z = {};\n");

  const isolatedProbeDir = resolve(root, "isolated-probe");
  await writeControlledProbePackage(
    isolatedProbeDir,
    isolatedConsumer,
    controlledBoundaryExamples.slice(0, 1),
    quotedRootBoundaryExamples.slice(0, 1),
  );
  const generatedSource = await readFile(
    resolve(isolatedProbeDir, "bin/cli-probe.js"),
    "utf8",
  );
  const expectedCoreUrl = pathToFileURL(
    realpathSync.native(resolve(corePkgDir, "dist/index.js")),
  ).href;
  assert.ok(generatedSource.includes(expectedCoreUrl), generatedSource);
});
