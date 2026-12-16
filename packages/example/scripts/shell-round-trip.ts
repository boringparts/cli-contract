import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { release as osRelease } from "node:os";
import path, { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { SupportedShell } from "./installed-command.ts";

/** Canonical target shell labels projected into formal `--help` `Examples` blocks. */
export const helpTargetShells = [
  "sh",
  "Bash",
  "Zsh",
  "PowerShell 7.6",
] as const;

export type HelpTargetShell = (typeof helpTargetShells)[number];

export const helpShellToSupportedShell: Readonly<
  Record<HelpTargetShell, SupportedShell>
> = {
  sh: "sh",
  Bash: "bash",
  Zsh: "zsh",
  "PowerShell 7.6": "pwsh",
};

export type ParsedHelpExampleEntry =
  | Readonly<{
      readonly kind: "command";
      readonly shells: readonly HelpTargetShell[];
      readonly commandLine: string;
    }>
  | Readonly<{
      readonly kind: "json";
      readonly shells: readonly HelpTargetShell[];
      readonly rootName: string;
      readonly argv: readonly string[];
      readonly arrayLine: string;
    }>;

export interface ParsedHelpExample {
  readonly entries: readonly ParsedHelpExampleEntry[];
}

export interface ParseHelpExamplesOptions {
  readonly heading?: string;
}

const helpTargetShellSet = new Set<string>(helpTargetShells);

function parseShellLabelList(rawList: string): readonly HelpTargetShell[] {
  const parts = rawList.split(", ");
  if (
    parts.length === 0 ||
    parts.some((part) => !helpTargetShellSet.has(part))
  ) {
    throw new Error(`Invalid shell label list in help Examples: ${rawList}`);
  }
  return parts as HelpTargetShell[];
}

function decodeJsonHeaderRoot(rootSegment: string): string {
  if (rootSegment.startsWith('"')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rootSegment);
    } catch (error) {
      throw new Error(
        `Invalid JSON-quoted root name in help Examples: ${JSON.stringify(rootSegment)}`,
        { cause: error },
      );
    }
    if (typeof parsed !== "string") {
      throw new Error(
        `Expected JSON string root name in help Examples, got ${typeof parsed}`,
      );
    }
    return parsed;
  }
  if (
    rootSegment.length === 0 ||
    rootSegment.trim() !== rootSegment ||
    rootSegment.includes('"') ||
    rootSegment.includes("\\") ||
    rootSegment.includes(" · ") ||
    rootSegment.startsWith("· ") ||
    rootSegment.endsWith(" ·") ||
    rootSegment === "·"
  ) {
    throw new Error(
      `Malformed unquoted root name in JSON Examples header: ${JSON.stringify(rootSegment)}`,
    );
  }
  return rootSegment;
}

function parseJsonArgvLine(arrayLine: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(arrayLine);
  } catch (error) {
    throw new Error(
      `Malformed JSON fallback line in help Examples: ${JSON.stringify(arrayLine)}`,
      { cause: error },
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => typeof item === "string")
  ) {
    throw new Error(
      `Expected JSON array of strings in help Examples fallback, got ${arrayLine}`,
    );
  }
  return parsed;
}

function extractExamplesSectionLines(
  helpText: string,
  heading: string,
): readonly string[] {
  const lines = helpText.split("\n");
  const headingIndex = lines.findIndex(
    (line, index) =>
      line === heading && (index === 0 || lines[index - 1] === ""),
  );
  if (headingIndex === -1) {
    throw new Error(
      `Help output is missing the ${JSON.stringify(heading)} section`,
    );
  }
  const sectionLines: string[] = [];
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "") break;
    sectionLines.push(line);
  }
  if (sectionLines.length === 0) {
    throw new Error(
      `Help ${JSON.stringify(heading)} section contains no example entries`,
    );
  }
  return sectionLines;
}

/**
 * Parses the formal `--help` `Examples` section into logical examples,
 * preserving shared lines, shell-grouped commands, and JSON fallback entries.
 */
export function parseHelpExamplesSection(
  helpText: string,
  options: ParseHelpExamplesOptions = {},
): readonly ParsedHelpExample[] {
  const heading = options.heading ?? "Examples";
  const lines = extractExamplesSectionLines(helpText, heading);
  const examples: ParsedHelpExample[] = [];
  let currentEntries: ParsedHelpExampleEntry[] = [];
  let coveredShells = new Set<HelpTargetShell>();

  const recordEntry = (entry: ParsedHelpExampleEntry): void => {
    for (const shell of entry.shells) {
      if (coveredShells.has(shell)) {
        throw new Error(
          `Duplicate shell ${JSON.stringify(shell)} in help Examples group`,
        );
      }
      coveredShells.add(shell);
    }
    currentEntries.push(entry);
    if (coveredShells.size === helpTargetShells.length) {
      examples.push({ entries: currentEntries });
      currentEntries = [];
      coveredShells = new Set<HelpTargetShell>();
    }
  };

  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (
      line === undefined ||
      !line.startsWith("  ") ||
      line.startsWith("    ")
    ) {
      throw new Error(
        `Malformed indentation in help Examples line: ${JSON.stringify(line)}`,
      );
    }
    const summary = line.slice(2);
    const nextLine = lines[index + 1];
    if (nextLine !== undefined && nextLine.startsWith("    ")) {
      const detail = nextLine.slice(4);
      if (detail.length === 0) {
        throw new Error(
          `Empty detail line for help Examples entry: ${JSON.stringify(summary)}`,
        );
      }
      if (summary.endsWith(" · JSON")) {
        const withoutSuffix = summary.slice(0, -" · JSON".length);
        let shells: readonly HelpTargetShell[];
        let rootSegment: string;
        if (withoutSuffix.startsWith('"')) {
          shells = [...helpTargetShells];
          rootSegment = withoutSuffix;
        } else {
          const separatorIndex = withoutSuffix.indexOf(" · ");
          if (separatorIndex >= 0) {
            shells = parseShellLabelList(
              withoutSuffix.slice(0, separatorIndex),
            );
            rootSegment = withoutSuffix.slice(separatorIndex + 3);
          } else {
            shells = [...helpTargetShells];
            rootSegment = withoutSuffix;
          }
        }
        recordEntry({
          kind: "json",
          shells,
          rootName: decodeJsonHeaderRoot(rootSegment),
          argv: parseJsonArgvLine(detail),
          arrayLine: detail,
        });
      } else {
        if (
          coveredShells.size === 0 &&
          parseShellLabelList(summary).length === helpTargetShells.length
        ) {
          throw new Error(
            `Unexpected grouped detail entry covering all shells without divergence: ${JSON.stringify(summary)}`,
          );
        }
        recordEntry({
          kind: "command",
          shells: parseShellLabelList(summary),
          commandLine: detail,
        });
      }
      index += 2;
      continue;
    }

    if (coveredShells.size > 0) {
      throw new Error(
        `Incomplete shell coverage before shared help Examples line: ${JSON.stringify(summary)}`,
      );
    }
    recordEntry({
      kind: "command",
      shells: [...helpTargetShells],
      commandLine: summary,
    });
    index += 1;
  }

  if (coveredShells.size > 0) {
    throw new Error(
      `Incomplete shell coverage in help Examples group (covered: ${[...coveredShells].join(", ")})`,
    );
  }

  return examples;
}

export interface CapturedInvocation {
  readonly nodeVersion: string;
  readonly execPath: string;
  readonly rawEntry: string | null;
  readonly resolvedEntry: string | null;
  readonly argv: readonly string[];
}

export interface PreparedArgvCapture {
  readonly captureFile: string;
  readonly extraEnv: Readonly<Record<string, string | undefined>>;
}

export interface ArgvCaptureHarness {
  readonly preloadFile: string;
  prepareRun(baseEnv?: NodeJS.ProcessEnv): PreparedArgvCapture;
}

export interface VerifyCapturedInvocationInput {
  readonly label: string;
  readonly commandLine: string;
  readonly shell: SupportedShell;
  readonly shellVersion: string;
  readonly platform: NodeJS.Platform;
  readonly expectedRuntimeVersion: string;
  readonly expectedEntryPath: string;
  readonly expectedArgv: readonly string[];
  readonly expectedStatus: number;
  readonly expectedStdout?: string;
  readonly expectedStderr?: string;
  readonly captureFile: string;
  readonly result: {
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly seed?: number;
  readonly counterexample?: string;
  readonly validateStdout?: (stdout: string) => void;
}

const preloadSource = `"use strict";
const fs = require("node:fs");
const captureFile = process.env.CLI_CONTRACT_CAPTURE_FILE;
if (captureFile) {
  delete process.env.CLI_CONTRACT_CAPTURE_FILE;
  if (process.env.CLI_CONTRACT_RESTORE_NODE_OPTIONS !== undefined) {
    process.env.NODE_OPTIONS = process.env.CLI_CONTRACT_RESTORE_NODE_OPTIONS;
    delete process.env.CLI_CONTRACT_RESTORE_NODE_OPTIONS;
  } else {
    delete process.env.NODE_OPTIONS;
  }
  const rawEntry = process.argv[1];
  let resolvedEntry = null;
  if (rawEntry) {
    try {
      resolvedEntry = fs.realpathSync.native(rawEntry);
    } catch {
      resolvedEntry = rawEntry;
    }
  }
  fs.writeFileSync(
    captureFile,
    JSON.stringify({
      nodeVersion: process.versions.node,
      execPath: process.execPath,
      rawEntry: rawEntry ?? null,
      resolvedEntry,
      argv: process.argv.slice(2),
    }),
    "utf8",
  );
}
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCaseInsensitiveEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const exact = env[name];
  if (exact !== undefined) return exact;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

/**
 * Formats a `NODE_OPTIONS` value containing `--require "<preloadFile>"` with
 * backslashes and double quotes escaped so Node's option parser preserves Windows paths.
 */
export function formatNodeOptionsWithPreload(
  preloadFile: string,
  existingNodeOptions?: string,
): string {
  const escapedPreload = preloadFile
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"');
  const requireFlag = `--require "${escapedPreload}"`;
  return existingNodeOptions !== undefined &&
    existingNodeOptions.trim().length > 0
    ? `${existingNodeOptions} ${requireFlag}`
    : requireFlag;
}

/**
 * Writes the temporary `--require` preload `.cjs` probe into `captureRoot` and
 * returns a per-invocation environment generator with isolated capture files.
 */
export async function createArgvCaptureHarness(
  captureRoot: string,
): Promise<ArgvCaptureHarness> {
  await mkdir(captureRoot, { recursive: true });
  const preloadFile = resolve(captureRoot, "capture-argv.cjs");
  await writeFile(preloadFile, preloadSource, "utf8");
  let counter = 0;
  return {
    preloadFile,
    prepareRun(baseEnv = process.env) {
      counter += 1;
      const captureFile = resolve(captureRoot, `capture-${counter}.json`);
      const existingNodeOptions = readCaseInsensitiveEnv(
        baseEnv,
        "NODE_OPTIONS",
        process.platform,
      );
      const hasRestoreVar =
        readCaseInsensitiveEnv(
          baseEnv,
          "CLI_CONTRACT_RESTORE_NODE_OPTIONS",
          process.platform,
        ) !== undefined;
      return {
        captureFile,
        extraEnv: {
          NODE_OPTIONS: formatNodeOptionsWithPreload(
            preloadFile,
            existingNodeOptions,
          ),
          CLI_CONTRACT_CAPTURE_FILE: captureFile,
          ...(existingNodeOptions !== undefined
            ? { CLI_CONTRACT_RESTORE_NODE_OPTIONS: existingNodeOptions }
            : hasRestoreVar
              ? { CLI_CONTRACT_RESTORE_NODE_OPTIONS: undefined }
              : {}),
        },
      };
    },
  };
}

function formatArgvMismatch(
  expectedArgv: readonly string[],
  actualArgv: readonly string[],
): string {
  const limit = Math.max(expectedArgv.length, actualArgv.length);
  let firstDiff = -1;
  for (let index = 0; index < limit; index += 1) {
    if (expectedArgv[index] !== actualArgv[index]) {
      firstDiff = index;
      break;
    }
  }
  return `expectedArgv=${JSON.stringify(expectedArgv)} (length=${expectedArgv.length}), actualArgv=${JSON.stringify(actualArgv)} (length=${actualArgv.length}), firstDiffIndex=${firstDiff}`;
}

function formatVerificationContext(input: {
  readonly label: string;
  readonly platform: NodeJS.Platform;
  readonly expectedRuntimeVersion: string;
  readonly shell: SupportedShell;
  readonly shellVersion: string;
  readonly commandLine: string;
  readonly seed?: number;
  readonly counterexample?: string;
}): string {
  const parts = [
    `label=${input.label}`,
    `platform=${input.platform} (${osRelease()})`,
    `targetNode=${input.expectedRuntimeVersion}`,
    `shell=${input.shell} (${input.shellVersion})`,
    `commandLine=${JSON.stringify(input.commandLine)}`,
    ...(input.seed === undefined ? [] : [`seed=0x${input.seed.toString(16)}`]),
    ...(input.counterexample === undefined
      ? []
      : [`counterexample=${input.counterexample}`]),
  ];
  return parts.join(", ");
}

function parseCapturedFile(
  captureFile: string,
  context: string,
): CapturedInvocation {
  if (!existsSync(captureFile)) {
    throw new Error(
      `Capture file is missing (${captureFile}); the shell command did not invoke the instrumented Node.js entrypoint [${context}]`,
    );
  }
  const rawText = readFileSync(captureFile, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Capture file contains invalid JSON (${captureFile}): ${rawText} [${context}]`,
      { cause: error },
    );
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.nodeVersion !== "string" ||
    typeof parsed.execPath !== "string" ||
    (parsed.rawEntry !== null && typeof parsed.rawEntry !== "string") ||
    (parsed.resolvedEntry !== null &&
      typeof parsed.resolvedEntry !== "string") ||
    !Array.isArray(parsed.argv) ||
    !parsed.argv.every((item) => typeof item === "string")
  ) {
    throw new Error(
      `Capture file schema mismatch (${captureFile}): ${rawText} [${context}]`,
    );
  }
  return {
    nodeVersion: parsed.nodeVersion,
    execPath: parsed.execPath,
    rawEntry: parsed.rawEntry,
    resolvedEntry: parsed.resolvedEntry,
    argv: parsed.argv,
  };
}

/**
 * Verifies the `--require` preload capture (entry path, Node.js version, and
 * exact received argument vector) alongside process exit status and output streams.
 */
export function verifyCapturedInvocation(
  input: VerifyCapturedInvocationInput,
): CapturedInvocation {
  const context = formatVerificationContext(input);
  if (input.result.signal !== null) {
    throw new Error(
      `Process terminated by signal ${input.result.signal} (stdout=${JSON.stringify(input.result.stdout)}, stderr=${JSON.stringify(input.result.stderr)}) [${context}]`,
    );
  }

  const captured = parseCapturedFile(input.captureFile, context);
  const expectedResolvedEntry = realpathSync.native(input.expectedEntryPath);
  if (captured.resolvedEntry !== expectedResolvedEntry) {
    throw new Error(
      `Captured entry mismatch: expected ${expectedResolvedEntry}, got ${String(captured.resolvedEntry)} [${context}]`,
    );
  }
  if (captured.nodeVersion !== input.expectedRuntimeVersion) {
    throw new Error(
      `Captured Node.js version mismatch: expected ${input.expectedRuntimeVersion}, got ${captured.nodeVersion} [${context}]`,
    );
  }

  try {
    assert.deepStrictEqual(captured.argv, input.expectedArgv);
  } catch (error) {
    throw new Error(
      `Captured argv mismatch: ${formatArgvMismatch(input.expectedArgv, captured.argv)} [${context}]`,
      { cause: error },
    );
  }

  if (input.result.status !== input.expectedStatus) {
    throw new Error(
      `Process exit status mismatch: expected ${input.expectedStatus}, got ${String(input.result.status)} (stdout=${JSON.stringify(input.result.stdout)}, stderr=${JSON.stringify(input.result.stderr)}) [${context}]`,
    );
  }
  if (
    input.expectedStdout !== undefined &&
    input.result.stdout !== input.expectedStdout
  ) {
    throw new Error(
      `Process stdout mismatch: expected ${JSON.stringify(input.expectedStdout)}, got ${JSON.stringify(input.result.stdout)} [${context}]`,
    );
  }
  if (
    input.expectedStderr !== undefined &&
    input.result.stderr !== input.expectedStderr
  ) {
    throw new Error(
      `Process stderr mismatch: expected ${JSON.stringify(input.expectedStderr)}, got ${JSON.stringify(input.result.stderr)} [${context}]`,
    );
  }
  if (input.validateStdout !== undefined) {
    try {
      input.validateStdout(input.result.stdout);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Process stdout validation failed: ${detail} [${context}]`,
        {
          cause: error,
        },
      );
    }
  }

  return captured;
}

export interface ShellRoundTripLauncher {
  readonly commandName: string;
  readonly entryPath: string;
  readonly runtimeVersion: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  runInShell(
    commandLine: string,
    options?: {
      readonly shell?: SupportedShell;
      readonly cwd?: string;
      readonly extraEnv?: Readonly<Record<string, string | undefined>>;
    },
  ): {
    readonly shell: SupportedShell;
    readonly shellVersion: string;
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
  };
}

export interface ExpectedHelpExample {
  readonly label: string;
  readonly expectedRootName: string;
  readonly expectedArgv: readonly string[];
  readonly expectedStatus: number;
  readonly expectedStdout?: string;
  readonly expectedStderr?: string;
  readonly validateStdout?: (stdout: string) => void;
  readonly seed?: number;
}

export interface VerifyHelpExamplesRoundTripOptions {
  readonly launcher: ShellRoundTripLauncher;
  readonly requiredShells: readonly SupportedShell[];
  readonly helpCommandLine: string;
  readonly expectedExamples: readonly ExpectedHelpExample[];
  readonly captureHarness: ArgvCaptureHarness;
  readonly workDir: string;
  readonly helpHeading?: string;
}

export interface HelpExamplesRoundTripSummary {
  readonly exampleCount: number;
  readonly executedCommandCount: number;
  readonly verifiedJsonCount: number;
  readonly executedShells: readonly SupportedShell[];
}

/**
 * Creates a temporary working directory containing glob-bait files (`bait.ts`,
 * `file1.txt`, `a`) so any unquoted wildcard in a shell command line expands
 * and fails the argument round-trip check immediately.
 */
export async function createGlobBaitDirectory(workDir: string): Promise<void> {
  await mkdir(workDir, { recursive: true });
  await Promise.all([
    writeFile(resolve(workDir, "bait.ts"), "", "utf8"),
    writeFile(resolve(workDir, "file1.txt"), "", "utf8"),
    writeFile(resolve(workDir, "a"), "", "utf8"),
  ]);
}

/**
 * Runs `<cmd> --help` without `--require` preloading, extracts applicable
 * command lines and JSON fallbacks from the formal `Examples` section,
 * executes every applicable command line verbatim in every required shell with
 * `--require` capture, and validates JSON fallbacks without executing them.
 */
export function verifyHelpExamplesRoundTrip(
  options: VerifyHelpExamplesRoundTripOptions,
): HelpExamplesRoundTripSummary {
  const { launcher, requiredShells, helpCommandLine, expectedExamples } =
    options;
  const requiredShellSet = new Set<SupportedShell>(requiredShells);
  const helpResult = launcher.runInShell(helpCommandLine, {
    cwd: options.workDir,
  });
  if (
    helpResult.signal !== null ||
    helpResult.status !== 0 ||
    helpResult.stderr !== ""
  ) {
    throw new Error(
      `Failed reading help from ${helpCommandLine} (status=${String(helpResult.status)}, signal=${String(helpResult.signal)}, stderr=${JSON.stringify(helpResult.stderr)})`,
    );
  }

  const parsedExamples = parseHelpExamplesSection(
    helpResult.stdout,
    options.helpHeading === undefined ? {} : { heading: options.helpHeading },
  );
  if (parsedExamples.length !== expectedExamples.length) {
    throw new Error(
      `Help Examples count mismatch for ${helpCommandLine}: expected ${expectedExamples.length}, got ${parsedExamples.length}`,
    );
  }

  let executedCommandCount = 0;
  let verifiedJsonCount = 0;
  const executedShells = new Set<SupportedShell>();

  for (let index = 0; index < expectedExamples.length; index += 1) {
    const expected = expectedExamples[index];
    const parsed = parsedExamples[index];
    if (expected === undefined || parsed === undefined) continue;

    const coveredRequiredShells = new Set<SupportedShell>();
    for (const entry of parsed.entries) {
      if (entry.kind === "json") {
        const seedPart =
          expected.seed === undefined
            ? ""
            : `, seed=0x${expected.seed.toString(16)}`;
        if (entry.rootName !== expected.expectedRootName) {
          throw new Error(
            `JSON fallback rootName mismatch for ${expected.label}: expected ${JSON.stringify(expected.expectedRootName)}, got ${JSON.stringify(entry.rootName)} [platform=${launcher.platform} (${osRelease()}), targetNode=${launcher.runtimeVersion}${seedPart}]`,
          );
        }
        try {
          assert.deepStrictEqual(entry.argv, expected.expectedArgv);
        } catch (error) {
          throw new Error(
            `JSON fallback argv mismatch for ${expected.label}: ${formatArgvMismatch(expected.expectedArgv, entry.argv)} [platform=${launcher.platform} (${osRelease()}), targetNode=${launcher.runtimeVersion}${seedPart}]`,
            { cause: error },
          );
        }
        verifiedJsonCount += 1;
        for (const helpShell of entry.shells) {
          const supported = helpShellToSupportedShell[helpShell];
          if (requiredShellSet.has(supported)) {
            coveredRequiredShells.add(supported);
          }
        }
        continue;
      }

      for (const helpShell of entry.shells) {
        const shell = helpShellToSupportedShell[helpShell];
        if (!requiredShellSet.has(shell)) continue;
        const prepared = options.captureHarness.prepareRun(launcher.env);
        const result = launcher.runInShell(entry.commandLine, {
          shell,
          cwd: options.workDir,
          extraEnv: prepared.extraEnv,
        });
        verifyCapturedInvocation({
          label: expected.label,
          commandLine: entry.commandLine,
          shell,
          shellVersion: result.shellVersion,
          platform: launcher.platform,
          expectedRuntimeVersion: launcher.runtimeVersion,
          expectedEntryPath: launcher.entryPath,
          expectedArgv: expected.expectedArgv,
          expectedStatus: expected.expectedStatus,
          ...(expected.expectedStdout === undefined
            ? {}
            : { expectedStdout: expected.expectedStdout }),
          ...(expected.expectedStderr === undefined
            ? {}
            : { expectedStderr: expected.expectedStderr }),
          ...(expected.validateStdout === undefined
            ? {}
            : { validateStdout: expected.validateStdout }),
          ...(expected.seed === undefined ? {} : { seed: expected.seed }),
          captureFile: prepared.captureFile,
          result,
        });
        executedCommandCount += 1;
        executedShells.add(shell);
        coveredRequiredShells.add(shell);
      }
    }

    const missingRequired = requiredShells.filter(
      (shell) => !coveredRequiredShells.has(shell),
    );
    if (missingRequired.length > 0) {
      throw new Error(
        `Help example ${expected.label} did not cover required platform shells: ${missingRequired.join(", ")}`,
      );
    }
  }

  return {
    exampleCount: expectedExamples.length,
    executedCommandCount,
    verifiedJsonCount,
    executedShells: [...executedShells],
  };
}

export interface ControlledProbeSample {
  readonly label: string;
  readonly tags: readonly string[];
  readonly target: string;
  readonly paths: readonly string[];
  readonly outputMode?: "structured" | "alt";
  readonly seed?: number;
}

export const defaultShellRoundTripSeed = 0x5eed0901;

export const controlledBoundaryExamples: readonly ControlledProbeSample[] = [
  {
    label: "empty-and-consecutive-separator",
    tags: ["", "alpha", "beta"],
    target: "",
    paths: ["--", "", "final"],
  },
  {
    label: "quotes-backslashes-windows-unc-paths",
    tags: ['"double"', 'a\\"b', '\\"', "\\", "\\\\"],
    target: "C:\\Users\\Alice\\",
    paths: [
      "D:\\Program Files (x86)\\App\\",
      "\\\\server\\share\\file.txt",
      "\\\\?\\C:\\path\\",
    ],
  },
  {
    label: "variables-substitutions-wildcards-operators",
    tags: [
      "$HOME",
      "${HOME}",
      "$(printf injected)",
      "`printf other`",
      "$env:PATH",
    ],
    target: "*.ts",
    paths: ["file?.txt", "[a-z]", "a;b|c&d>e<f", "!history", "#comment"],
  },
  {
    label: "leading-dash-numeric-whitespace",
    tags: ["-leading", "--help", "-", " ", "two  spaces"],
    target: "0x10",
    paths: ["1e3", "123", "-tail"],
  },
  {
    label: "unicode-cjk-and-emoji",
    tags: ["中文参数", "café", "“curly double”"],
    target: "👩‍💻",
    paths: ["👨‍👩‍👧‍👦", "❤️", "emoji 👩‍💻 & 中文"],
  },
  {
    label: "single-and-curly-quotes",
    tags: ["'", "''", "O'Ada", "'leading", "trailing'"],
    target: "O’Ada",
    paths: ["‘left’", "‚low‚", "‛high‛", "'‘’‚‛"],
  },
  {
    label: "powershell-stop-parsing",
    tags: ["--%foo", "--flag=--%"],
    target: "--%",
    paths: ["after"],
  },
  {
    label: "powershell-tilde-expansion",
    tags: ["~alice", "--path=~/docs"],
    target: "~",
    paths: ["~/docs", "~\\docs"],
  },
  {
    label: "explicit-output-mode",
    tags: ["mode-check"],
    target: "value",
    paths: ["second"],
    outputMode: "alt",
  },
  {
    label: "json-fallback-controls-and-newlines",
    tags: ["line\nbreak", "crlf\r\nvalue", "cr\rvalue", "tab\tvalue"],
    target: "esc\x1b[31m",
    paths: ["del\x7f", "nel\x85", "csi\x9b31m", "lsep\u2028", "psep\u2029"],
  },
];

export const quotedRootBoundaryExamples: readonly ControlledProbeSample[] = [
  {
    label: "quoted-root-copyable",
    tags: ["O'Ada", "$HOME"],
    target: "alice",
    paths: ["--", ""],
  },
  {
    label: "quoted-root-json-fallback",
    tags: [],
    target: "line\nbreak",
    paths: [],
  },
];

const fixedSeedTokenPool = [
  "",
  " ",
  "alpha",
  "--",
  "--%",
  "~",
  "~/docs",
  "~\\docs",
  "O'Ada",
  "O’Ada",
  '"double"',
  "\\",
  "C:\\Users\\Alice\\",
  "\\\\server\\share\\file.txt",
  "$HOME",
  "$(printf injected)",
  "`printf other`",
  "*.ts",
  "file?.txt",
  "-leading",
  "--help",
  "中文参数",
  "👩‍💻",
  "line\nbreak",
  "tab\tvalue",
  "esc\x1b[31m",
] as const;

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates deterministic multi-token boundary combinations from a fixed PRNG seed.
 */
export function generateFixedSeedProbeSamples(
  seed: number = defaultShellRoundTripSeed,
  count: number = 6,
): readonly ControlledProbeSample[] {
  const nextRandom = createMulberry32(seed);
  const pick = <T>(items: readonly T[]): T => {
    const selected = items[Math.floor(nextRandom() * items.length)];
    if (selected === undefined) {
      throw new Error("Empty fixed-seed token pool");
    }
    return selected;
  };

  const samples: ControlledProbeSample[] = [];
  for (let index = 0; index < count; index += 1) {
    const tagCount = Math.floor(nextRandom() * 3);
    const tags: string[] = [];
    for (let tagIndex = 0; tagIndex < tagCount; tagIndex += 1) {
      tags.push(pick(fixedSeedTokenPool));
    }
    const target = pick(fixedSeedTokenPool);
    const pathCount = Math.floor(nextRandom() * 3);
    const paths: string[] = [];
    for (let pathIndex = 0; pathIndex < pathCount; pathIndex += 1) {
      paths.push(pick(fixedSeedTokenPool));
    }
    const outputMode = nextRandom() < 0.25 ? "alt" : undefined;
    samples.push({
      label: `seeded-sample-${index}`,
      tags,
      target,
      paths,
      ...(outputMode === undefined ? {} : { outputMode }),
      seed,
    });
  }
  return samples;
}

/**
 * Computes the independent expected CLI argument vector for a controlled probe sample.
 */
export function expectedProbeArgv(sample: ControlledProbeSample): string[] {
  return [
    ...(sample.outputMode === undefined
      ? []
      : [`--output=${sample.outputMode}`]),
    ...sample.tags.map((tag) => `--tag=${tag}`),
    "--",
    sample.target,
    ...sample.paths,
  ];
}

/**
 * Converts controlled probe samples into independent `ExpectedHelpExample` records.
 */
export function toExpectedProbeExamples(
  rootName: string,
  samples: readonly ControlledProbeSample[],
): readonly ExpectedHelpExample[] {
  return samples.map((sample) => {
    const expectedOutputMode = sample.outputMode ?? "structured";
    const expectedEnvelope = {
      schemaVersion: "3",
      command: "probe",
      outputMode: expectedOutputMode,
      kind: "data",
      variant: "echoed",
      data: {
        tags: [...sample.tags],
        target: sample.target,
        paths: [...sample.paths],
      },
    };
    return {
      label: `${rootName}:${sample.label}`,
      expectedRootName: rootName,
      expectedArgv: expectedProbeArgv(sample),
      expectedStatus: 0,
      expectedStderr: "",
      ...(sample.seed === undefined ? {} : { seed: sample.seed }),
      validateStdout(stdout) {
        const parsed: unknown = JSON.parse(stdout);
        assert.deepStrictEqual(parsed, expectedEnvelope);
      },
    };
  });
}

function isWithinResolvedDirectory(
  directory: string,
  candidate: string,
): boolean {
  const rel = path.relative(directory, candidate);
  return (
    rel !== "" &&
    !path.isAbsolute(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`)
  );
}

function serializeJsStringLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function buildControlledProbeEntrySource(options: {
  readonly rootName: string;
  readonly coreUrl: string;
  readonly nodeUrl: string;
  readonly zodUrl: string;
  readonly samples: readonly ControlledProbeSample[];
}): string {
  const examples = options.samples.map((sample) => {
    const input: Record<string, unknown> = { target: sample.target };
    if (sample.tags.length > 0) input.tags = [...sample.tags];
    if (sample.paths.length > 0) input.paths = [...sample.paths];
    return {
      input,
      ...(sample.outputMode === undefined
        ? {}
        : { outputMode: sample.outputMode }),
    };
  });

  return `#!/usr/bin/env node
import {
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
} from ${JSON.stringify(options.coreUrl)};
import { nodeCliOutput } from ${JSON.stringify(options.nodeUrl)};
import { z } from ${JSON.stringify(options.zodUrl)};

const inputSchema = z.object({
  tags: z.array(z.string()).optional(),
  target: z.string(),
  paths: z.array(z.string()).optional(),
});
const outputSchema = z.object({
  tags: z.array(z.string()),
  target: z.string(),
  paths: z.array(z.string()),
});

const define = defineCli();
const cli = define({
  root: "probe",
  help: helpCapability({
    headings: {
      usage: "Usage",
      arguments: "Arguments",
      options: "Options",
      examples: "Examples",
    },
    wording: {
      outputModePlaceholder: "mode",
      choicesAndDefault: "{usage} (choices: {choices}; default: {value})",
      list: "{left}, {right}",
    },
  }),
  usageFailureExitCode: 64,
  commands: {
    probe: {
      kind: "rootCommand",
      name: ${serializeJsStringLiteral(options.rootName)},
      description: "Controlled shell argument round-trip probe",
      fields: {
        tags: {
          kind: "repeatableOption",
          longOption: "--tag",
          description: "Probe tag",
        },
        target: { kind: "positional", description: "Probe target" },
        paths: { kind: "variadicPositional", description: "Probe paths" },
      },
      input: inputSchema,
      examples: ${serializeJsStringLiteral(examples)},
      outputs: ({ atomic }) => {
        const echo = atomic({
          success: {
            kind: "data",
            variants: {
              echoed: {
                description: "Echoed probe arguments",
                schema: outputSchema,
                exitCode: 0,
              },
            },
          },
          failures: {},
          handler({ input, outcome }) {
            return outcome.data.echoed({
              tags: input.tags ?? [],
              target: input.target,
              paths: input.paths ?? [],
            });
          },
        });
        return {
          default: "structured",
          modes: {
            structured: echo.structured({ description: "Structured mode" }),
            alt: echo.structured({ description: "Alternate structured mode" }),
          },
        };
      },
    },
  },
});

const invocation = parseCliInvocation(cli, process.argv.slice(2));
const write = nodeCliOutput({ stdout: process.stdout, stderr: process.stderr });
const result = await executeCli(cli, {
  invocation,
  dependencies: undefined,
  write,
});
process.exitCode = result.exitCode;
`;
}

function resolveConsumerModuleEntry(
  consumerRequire: NodeRequire,
  packageName: string,
  subpathSpecifier: string,
): string {
  const pkgJsonPath = realpathSync.native(
    consumerRequire.resolve(`${packageName}/package.json`),
  );
  const pkgRaw: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  if (isRecord(pkgRaw) && isRecord(pkgRaw.exports)) {
    const entry = pkgRaw.exports[subpathSpecifier];
    if (typeof entry === "string") {
      return realpathSync.native(resolve(dirname(pkgJsonPath), entry));
    }
    if (isRecord(entry)) {
      const target =
        typeof entry.import === "string"
          ? entry.import
          : typeof entry.default === "string"
            ? entry.default
            : undefined;
      if (target !== undefined) {
        return realpathSync.native(resolve(dirname(pkgJsonPath), target));
      }
    }
  }
  const fullSpecifier =
    subpathSpecifier === "."
      ? packageName
      : `${packageName}/${subpathSpecifier.replace(/^\.\//u, "")}`;
  return realpathSync.native(consumerRequire.resolve(fullSpecifier));
}

/**
 * Creates a temporary multi-example CLI package resolved strictly against the
 * installed `@boringparts/cli-contract` and `zod` inside `consumerProjectDir`.
 */
export async function writeControlledProbePackage(
  probeDir: string,
  consumerProjectDir: string,
  samples: readonly ControlledProbeSample[],
  quotedSamples: readonly ControlledProbeSample[],
): Promise<void> {
  const consumerRequire = createRequire(
    resolve(consumerProjectDir, "package.json"),
  );
  const coreResolved = resolveConsumerModuleEntry(
    consumerRequire,
    "@boringparts/cli-contract",
    ".",
  );
  const nodeResolved = resolveConsumerModuleEntry(
    consumerRequire,
    "@boringparts/cli-contract",
    "./node",
  );
  const zodResolved = resolveConsumerModuleEntry(consumerRequire, "zod", ".");
  const installedCoreRoot = realpathSync.native(
    resolve(consumerProjectDir, "node_modules/@boringparts/cli-contract"),
  );
  const installedZodRoot = realpathSync.native(
    resolve(consumerProjectDir, "node_modules/zod"),
  );
  if (
    !isWithinResolvedDirectory(installedCoreRoot, coreResolved) ||
    !isWithinResolvedDirectory(installedCoreRoot, nodeResolved) ||
    !isWithinResolvedDirectory(installedZodRoot, zodResolved)
  ) {
    throw new Error(
      `Controlled probe resolved dependencies outside ${consumerProjectDir}: core=${coreResolved}, node=${nodeResolved}, zod=${zodResolved}`,
    );
  }

  const coreUrl = pathToFileURL(coreResolved).href;
  const nodeUrl = pathToFileURL(nodeResolved).href;
  const zodUrl = pathToFileURL(zodResolved).href;

  await mkdir(resolve(probeDir, "bin"), { recursive: true });
  await writeFile(
    resolve(probeDir, "package.json"),
    `${JSON.stringify({
      name: "cli-contract-shell-probe",
      private: true,
      type: "module",
      bin: {
        "cli-probe": "./bin/cli-probe.js",
        "123cli": "./bin/123cli.js",
      },
    })}\n`,
    "utf8",
  );
  await writeFile(
    resolve(probeDir, "bin/cli-probe.js"),
    buildControlledProbeEntrySource({
      rootName: "cli-probe",
      coreUrl,
      nodeUrl,
      zodUrl,
      samples,
    }),
    "utf8",
  );
  await writeFile(
    resolve(probeDir, "bin/123cli.js"),
    buildControlledProbeEntrySource({
      rootName: "123cli",
      coreUrl,
      nodeUrl,
      zodUrl,
      samples: quotedSamples,
    }),
    "utf8",
  );
}
