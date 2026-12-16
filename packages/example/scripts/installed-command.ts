import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { release as osRelease, tmpdir } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";

import {
  controlledBoundaryExamples,
  createArgvCaptureHarness,
  createGlobBaitDirectory,
  defaultShellRoundTripSeed,
  generateFixedSeedProbeSamples,
  quotedRootBoundaryExamples,
  toExpectedProbeExamples,
  verifyCapturedInvocation,
  verifyHelpExamplesRoundTrip,
  writeControlledProbePackage,
  type ExpectedHelpExample,
} from "./shell-round-trip.ts";
import {
  prepareCommandSpawn,
  resolvePnpmCommand,
  type CommandTuple,
} from "./verify-consumer.ts";

export type SupportedShell = "sh" | "bash" | "zsh" | "pwsh";

export interface WritableOutput {
  write(chunk: string | Uint8Array): boolean;
}

export interface BuildIsolatedEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly pathDelimiter?: string;
}

export interface CommandResolutionCheckInput {
  readonly commandName: string;
  readonly resolvedPath: string;
  readonly expectedLauncherPath: string;
  readonly expectedEntryPath: string;
  readonly platform?: NodeJS.Platform;
  readonly realpath?: (targetPath: string) => string;
}

export interface VerifiedCommandResolution {
  readonly resolvedLauncher: string;
  readonly resolvedEntry: string;
}

export interface ShellInvocation {
  readonly executable: SupportedShell;
  readonly args: readonly string[];
}

export interface ProcessRunResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => ProcessRunResult;

export interface ProbeShellOptions {
  readonly runProcess?: ProcessRunner;
  readonly realpath?: (targetPath: string) => string;
}

export interface ProbedShell {
  readonly shell: SupportedShell;
  readonly version: string;
}

export interface ResolveNpmCliScriptOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (targetPath: string) => boolean;
  readonly realpath?: (targetPath: string) => string;
}

export interface ResolvedNpmTool {
  readonly npmExecutable: string;
  readonly npmCliScript?: string;
}

export interface RunInLauncherShellOptions {
  readonly shell?: SupportedShell;
  readonly cwd?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface ShellExecutionResult {
  readonly shell: SupportedShell;
  readonly shellVersion: string;
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface InstalledExampleLauncher {
  readonly commandName: string;
  readonly projectDir: string;
  readonly entryPath: string;
  readonly launcherDir: string;
  readonly binDir: string;
  readonly expectedLauncherPath: string;
  readonly runtimeVersion: string;
  readonly targetNodeExecPath: string;
  readonly targetNodeBinDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly requiredShells: readonly ProbedShell[];
  runInShell(
    commandLine: string,
    options?: RunInLauncherShellOptions,
  ): ShellExecutionResult;
}

export interface WithInstalledExampleCommandOptions {
  readonly project: string;
  readonly runtimeVersion: string;
  readonly commandName?: string;
  readonly entryRelativePath?: string;
  readonly targetNodeExecPath?: string;
  readonly tempRoot?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly stderr?: WritableOutput;
  readonly report?: WritableOutput;
}

export interface VerifyControlledExampleShellRoundTripOptions {
  readonly project: string;
  readonly runtimeVersion: string;
  readonly targetNodeExecPath?: string;
  readonly tempRoot?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly stderr?: WritableOutput;
  readonly report?: WritableOutput;
  readonly seed?: number;
}

interface DiagnosticState {
  actualNodeVersion: string;
  shell: string;
  shellVersion: string;
  requiredShells?: string;
  commandLine?: string;
  expectedLauncherPath?: string;
  actualLauncherPath?: string;
}

const defaultCommandName = "user";
const defaultEntryRelativePath = "dist/main.js";
const defaultShellTimeoutMs = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPathEnvEntries(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  delimiter: string,
): readonly string[] {
  const entries: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const matches =
      platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH";
    if (!matches || value === undefined || value.length === 0) continue;
    for (const item of value.split(delimiter)) {
      if (item.length > 0) entries.push(item);
    }
  }
  return entries;
}

function defaultRunProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ProcessRunResult {
  const result = spawnSync(command, args, { env, encoding: "utf8" });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

function runHostCommand(
  command: CommandTuple,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ProcessRunResult {
  const prepared = prepareCommandSpawn(command, args, { env, platform });
  const result = spawnSync(prepared.file, [...prepared.args], {
    cwd,
    env,
    encoding: "utf8",
    shell: prepared.shell,
    windowsVerbatimArguments: prepared.windowsVerbatimArguments,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

/**
 * Returns the platform-required native shells that must all be present for
 * full installed-command round-trip verification (never substituted on failure).
 */
export function requiredShellsForPlatform(
  platform: NodeJS.Platform,
): readonly SupportedShell[] {
  if (platform === "linux") return ["sh", "bash"];
  if (platform === "darwin") return ["sh", "bash", "zsh"];
  if (platform === "win32") return ["pwsh"];
  throw new Error(
    `Unsupported platform for installed example verification: ${platform}`,
  );
}

function primaryShellForPlatform(platform: NodeJS.Platform): SupportedShell {
  const [primary] = requiredShellsForPlatform(platform);
  if (primary === undefined) {
    throw new Error(
      `Unsupported platform for installed example verification: ${platform}`,
    );
  }
  return primary;
}

function normalizePathForComparison(
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    return win32.normalize(targetPath).toLowerCase();
  }
  return posix.normalize(targetPath);
}

/**
 * Builds an isolated subprocess environment with `prependDirs` placed ahead of
 * existing PATH entries, normalizing Windows `Path`/`PATH` casing to one key
 * and stripping `BASH_ENV`/`ENV` shell startup hooks.
 */
export function buildIsolatedEnv(
  prependDirs: readonly string[],
  options: BuildIsolatedEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const extraEnv = options.extraEnv ?? {};
  const delimiter =
    options.pathDelimiter ??
    (platform === "win32" ? win32.delimiter : posix.delimiter);

  const env: NodeJS.ProcessEnv = {};
  const existingPathParts: string[] = [];
  let pathKey = platform === "win32" ? "Path" : "PATH";
  let sawPathKey = false;

  for (const [key, value] of Object.entries(baseEnv)) {
    const upperKey = key.toUpperCase();
    const isPathKey =
      platform === "win32" ? upperKey === "PATH" : key === "PATH";
    if (isPathKey) {
      if (!sawPathKey || key === "Path") {
        pathKey = key;
      }
      sawPathKey = true;
      if (value !== undefined && value.length > 0) {
        existingPathParts.push(value);
      }
      continue;
    }
    const isShellStartupHook =
      platform === "win32"
        ? upperKey === "BASH_ENV" || upperKey === "ENV"
        : key === "BASH_ENV" || key === "ENV";
    if (isShellStartupHook) {
      continue;
    }
    if (value !== undefined) {
      env[key] = value;
    }
  }

  const combinedPath = [...prependDirs, ...existingPathParts].filter(
    (entry) => entry.length > 0,
  );
  env[pathKey] = combinedPath.join(delimiter);

  for (const [key, value] of Object.entries(extraEnv)) {
    if (platform === "win32") {
      for (const existingKey of Object.keys(env)) {
        if (existingKey.toUpperCase() === key.toUpperCase()) {
          delete env[existingKey];
        }
      }
    }
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return env;
}

/**
 * Verifies that a shell-resolved command points exclusively to the generated
 * local launcher (`.ps1` on Windows, symlink to `dist/main.js` on POSIX).
 */
export function verifyCommandResolution(
  input: CommandResolutionCheckInput,
): VerifiedCommandResolution {
  const platform = input.platform ?? process.platform;
  const pathModule = platform === "win32" ? win32 : posix;
  const resolveRealPath =
    input.realpath ?? ((targetPath: string) => realpathSync.native(targetPath));

  const trimmedResolved = input.resolvedPath.trim();
  if (trimmedResolved.length === 0) {
    throw new Error(
      `Command "${input.commandName}" was not found in shell PATH (expected ${input.expectedLauncherPath})`,
    );
  }

  if (platform === "win32") {
    const actualLauncher = resolveRealPath(trimmedResolved);
    const expectedLauncher = resolveRealPath(input.expectedLauncherPath);
    if (
      normalizePathForComparison(actualLauncher, "win32") !==
      normalizePathForComparison(expectedLauncher, "win32")
    ) {
      throw new Error(
        `Command "${input.commandName}" resolved to unexpected launcher path: expected ${expectedLauncher}, got ${actualLauncher}`,
      );
    }
    return {
      resolvedLauncher: actualLauncher,
      resolvedEntry: resolveRealPath(input.expectedEntryPath),
    };
  }

  const resolvedName = pathModule.basename(trimmedResolved);
  const expectedName = pathModule.basename(input.expectedLauncherPath);
  if (resolvedName !== expectedName) {
    throw new Error(
      `Command "${input.commandName}" resolved to unexpected name: expected ${expectedName}, got ${resolvedName} (${trimmedResolved})`,
    );
  }

  const actualBinDir = resolveRealPath(pathModule.dirname(trimmedResolved));
  const expectedBinDir = resolveRealPath(
    pathModule.dirname(input.expectedLauncherPath),
  );
  if (actualBinDir !== expectedBinDir) {
    throw new Error(
      `Command "${input.commandName}" resolved outside isolated launcher bin directory: expected ${input.expectedLauncherPath}, got ${trimmedResolved}`,
    );
  }

  const resolvedEntry = resolveRealPath(trimmedResolved);
  const expectedEntry = resolveRealPath(input.expectedEntryPath);
  if (resolvedEntry !== expectedEntry) {
    throw new Error(
      `Command "${input.commandName}" launcher target mismatch: expected ${expectedEntry}, got ${resolvedEntry}`,
    );
  }

  return {
    resolvedLauncher: trimmedResolved,
    resolvedEntry,
  };
}

/**
 * Builds a shell-native command path lookup statement whose stdout prints the
 * resolved executable path for `commandName`.
 */
export function commandLookupStatement(
  shell: SupportedShell,
  commandName: string,
): string {
  if (shell === "pwsh") {
    const escaped = commandName.replace(
      /['\u2018\u2019\u201a\u201b]/g,
      (ch) => `'${ch}`,
    );
    return `(Get-Command '${escaped}' -ErrorAction Stop).Source`;
  }
  const escaped = commandName.replaceAll("'", "'\\''");
  return `command -v '${escaped}'`;
}

/**
 * Returns the executable and arguments used to execute one shell command line.
 */
export function resolveShellInvocation(
  shell: SupportedShell,
  commandLine: string,
): ShellInvocation {
  if (shell === "pwsh") {
    // Use -EncodedCommand (UTF-16LE Base64) to isolate commandLine on its own line
    // against CreateProcess quoting/parsing quirks, and forward $LASTEXITCODE / $?
    // because pwsh -Command squashes non-zero .ps1 exit codes (e.g. 2) to 1.
    const script = [
      "$LASTEXITCODE = $null",
      commandLine,
      "$__cliContractOk = $?",
      "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      "if (-not $__cliContractOk) { exit 1 }",
      "exit 0",
    ].join("\n");
    return {
      executable: "pwsh",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
    };
  }
  if (shell === "bash") {
    // Skip startup files explicitly: macOS bash 3.2 treats Node spawnSync's
    // socketpair stdin as a remote shell via isnetconn(stdin) and sources ~/.bashrc.
    return {
      executable: "bash",
      args: ["--noprofile", "--norc", "-c", commandLine],
    };
  }
  if (shell === "zsh") {
    return {
      executable: "zsh",
      args: ["-d", "-f", "-c", commandLine],
    };
  }
  return {
    executable: "sh",
    args: ["-c", commandLine],
  };
}

/**
 * Verifies that the required shell exists and satisfies platform requirements
 * (for example PowerShell 7.6 LTS on Windows) and returns its version string.
 */
export function probeRequiredShell(
  shell: SupportedShell,
  env: NodeJS.ProcessEnv,
  options: ProbeShellOptions = {},
): ProbedShell {
  const runProcess = options.runProcess ?? defaultRunProcess;
  const resolveRealPath =
    options.realpath ??
    ((targetPath: string) => realpathSync.native(targetPath));

  if (shell === "pwsh") {
    const result = runProcess(
      "pwsh",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PSVersionTable.PSVersion.ToString()",
      ],
      env,
    );
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? result.stderr.trim();
      throw new Error(
        `Required shell "pwsh" (PowerShell 7.6 LTS) is missing or failed to start: ${detail}`,
      );
    }
    const version = result.stdout.trim();
    if (!/^7\.6(?:\.|$)/u.test(version)) {
      throw new Error(
        `Required shell "pwsh" version 7.6.x (PowerShell 7.6 LTS), got "${version || "unknown"}"`,
      );
    }
    return { shell, version };
  }

  if (shell === "sh") {
    const result = runProcess("sh", ["-c", "command -v sh"], env);
    if (result.error || result.status !== 0 || result.stdout.trim() === "") {
      const detail = result.error?.message ?? result.stderr.trim();
      throw new Error(
        `Required shell "sh" is missing or failed to start: ${detail}`,
      );
    }
    const shellPath = result.stdout.trim();
    let version = shellPath;
    try {
      const target = resolveRealPath(shellPath);
      if (target !== shellPath) {
        version = `${shellPath} -> ${target}`;
      }
    } catch {
      // Keep the resolved command path when realpath is unavailable.
    }
    return { shell, version };
  }

  const result = runProcess(shell, ["--version"], env);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.trim();
    throw new Error(
      `Required shell "${shell}" is missing or failed to start: ${detail}`,
    );
  }
  const firstLine = result.stdout.trim().split(/\r?\n/u)[0] ?? "";
  return { shell, version: firstLine || shell };
}

/**
 * Probes every native shell required for `platform`, failing immediately if any
 * required shell is missing or fails version verification.
 */
export function probePlatformRequiredShells(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  options: ProbeShellOptions = {},
): readonly ProbedShell[] {
  return requiredShellsForPlatform(platform).map((shell) =>
    probeRequiredShell(shell, env, options),
  );
}

/**
 * Locates `npm` on PATH and resolves its underlying `npm-cli.js` entrypoint so
 * the target Node.js runtime can execute `npm` directly without `.cmd` shims.
 */
export function resolveNpmCliScript(
  options: ResolveNpmCliScriptOptions = {},
): ResolvedNpmTool {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const resolveRealPath =
    options.realpath ??
    ((targetPath: string) => realpathSync.native(targetPath));
  const pathModule = platform === "win32" ? win32 : posix;
  const searchDirs = readPathEnvEntries(env, platform, pathModule.delimiter);
  const candidateNames =
    platform === "win32" ? ["npm.cmd", "npm.exe", "npm"] : ["npm"];

  for (const dir of searchDirs) {
    for (const candidateName of candidateNames) {
      const candidatePath = pathModule.join(dir, candidateName);
      if (!exists(candidatePath)) continue;

      let resolvedCandidate = candidatePath;
      try {
        resolvedCandidate = resolveRealPath(candidatePath);
      } catch {
        // Continue using candidatePath if realpath cannot follow a non-link file.
      }

      const cliCandidates = [
        ...(pathModule.basename(resolvedCandidate) === "npm-cli.js"
          ? [resolvedCandidate]
          : []),
        pathModule.resolve(
          pathModule.dirname(candidatePath),
          "node_modules/npm/bin/npm-cli.js",
        ),
        pathModule.resolve(
          pathModule.dirname(candidatePath),
          "../lib/node_modules/npm/bin/npm-cli.js",
        ),
        pathModule.resolve(pathModule.dirname(resolvedCandidate), "npm-cli.js"),
        pathModule.resolve(
          pathModule.dirname(resolvedCandidate),
          "node_modules/npm/bin/npm-cli.js",
        ),
        pathModule.resolve(
          pathModule.dirname(resolvedCandidate),
          "../lib/node_modules/npm/bin/npm-cli.js",
        ),
      ];

      const npmCliScript = cliCandidates.find((entry) => exists(entry));
      return {
        npmExecutable: candidatePath,
        ...(npmCliScript === undefined ? {} : { npmCliScript }),
      };
    }
  }

  throw new Error(
    "Cannot locate npm on PATH to link the installed example command",
  );
}

async function readDeclaredBinEntry(
  project: string,
  commandName: string,
  entryRelativePath: string,
): Promise<string> {
  const entryPath = resolve(project, entryRelativePath);
  if (!existsSync(entryPath)) {
    throw new Error(`Built example entry does not exist: ${entryPath}`);
  }
  const manifestRaw = await readFile(resolve(project, "package.json"), "utf8");
  const manifest: unknown = JSON.parse(manifestRaw);
  if (!isRecord(manifest) || !isRecord(manifest.bin)) {
    throw new Error(
      `Project package.json at ${project} is missing a "bin" object for "${commandName}"`,
    );
  }
  const binTarget = manifest.bin[commandName];
  if (typeof binTarget !== "string" || binTarget.length === 0) {
    throw new Error(
      `Project package.json at ${project} is missing bin.${commandName}`,
    );
  }
  if (resolve(project, binTarget) !== entryPath) {
    throw new Error(
      `Project package.json bin.${commandName} mismatch: expected ${entryPath}, got ${resolve(project, binTarget)}`,
    );
  }
  return entryPath;
}

function resolveVerifiedTargetNode(
  project: string,
  runtimeVersion: string,
  requestedNodeExecPath: string | undefined,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  diagnostic: DiagnosticState,
): string {
  let targetNodeExecPath = requestedNodeExecPath;
  if (targetNodeExecPath === undefined) {
    const pnpm = resolvePnpmCommand({ env: baseEnv, platform });
    const located = runHostCommand(
      pnpm,
      ["exec", "node", "-p", "process.execPath"],
      project,
      baseEnv,
      platform,
    );
    if (located.error || located.status !== 0) {
      const detail = located.error?.message ?? located.stderr.trim();
      throw new Error(
        `Failed to resolve Node ${runtimeVersion} executable via pnpm in ${project}: ${detail}`,
      );
    }
    targetNodeExecPath = located.stdout.trim();
  }

  if (targetNodeExecPath.length === 0 || !existsSync(targetNodeExecPath)) {
    throw new Error(
      `Target Node ${runtimeVersion} executable does not exist: ${targetNodeExecPath || "empty"}`,
    );
  }

  const versionResult = runHostCommand(
    [targetNodeExecPath],
    ["-p", "process.versions.node"],
    project,
    baseEnv,
    platform,
  );
  if (versionResult.error || versionResult.status !== 0) {
    const detail = versionResult.error?.message ?? versionResult.stderr.trim();
    throw new Error(
      `Failed to read Node version from ${targetNodeExecPath}: ${detail}`,
    );
  }
  const actualNodeVersion = versionResult.stdout.trim();
  diagnostic.actualNodeVersion = actualNodeVersion || "unknown";
  if (actualNodeVersion !== runtimeVersion) {
    throw new Error(
      `Target Node version mismatch: expected ${runtimeVersion}, got ${actualNodeVersion} (${targetNodeExecPath})`,
    );
  }
  return targetNodeExecPath;
}

function formatDiagnosticSummary(
  platform: NodeJS.Platform,
  runtimeVersion: string,
  entryPath: string,
  diagnostic: DiagnosticState,
  error: unknown,
): string {
  const message = error instanceof Error ? error.message : String(error);
  const parts = [
    `platform=${platform} (${osRelease()})`,
    `targetNodeVersion=${runtimeVersion}`,
    `actualNodeVersion=${diagnostic.actualNodeVersion}`,
    `shell=${diagnostic.shell}${diagnostic.shellVersion ? ` (${diagnostic.shellVersion})` : ""}`,
    ...(diagnostic.requiredShells === undefined
      ? []
      : [`requiredShells=${diagnostic.requiredShells}`]),
    `entryPath=${entryPath}`,
    ...(diagnostic.expectedLauncherPath === undefined
      ? []
      : [`launcherPath=${diagnostic.expectedLauncherPath}`]),
    ...(diagnostic.actualLauncherPath === undefined
      ? []
      : [`resolvedCommandPath=${diagnostic.actualLauncherPath}`]),
    ...(diagnostic.commandLine === undefined
      ? []
      : [`commandLine=${JSON.stringify(diagnostic.commandLine)}`]),
  ];
  return `Installed example command failure [${parts.join(", ")}]: ${message}`;
}

async function runWithInstalledLauncher<T>(
  options: WithInstalledExampleCommandOptions,
  callback: (
    launcher: InstalledExampleLauncher,
    diagnostic: DiagnosticState,
  ) => Promise<T> | T,
): Promise<T> {
  const platform = process.platform;
  const commandName = options.commandName ?? defaultCommandName;
  const entryRelativePath =
    options.entryRelativePath ?? defaultEntryRelativePath;
  const baseEnv = options.baseEnv ?? process.env;
  const stderr = options.stderr ?? process.stderr;
  const tempRoot = options.tempRoot ?? tmpdir();
  const primaryShell = primaryShellForPlatform(platform);

  const diagnostic: DiagnosticState = {
    actualNodeVersion: "unresolved",
    shell: primaryShell,
    shellVersion: "",
  };

  const entryPath = resolve(options.project, entryRelativePath);
  let launcherDir: string | undefined;

  try {
    await readDeclaredBinEntry(options.project, commandName, entryRelativePath);
    const targetNodeExecPath = resolveVerifiedTargetNode(
      options.project,
      options.runtimeVersion,
      options.targetNodeExecPath,
      baseEnv,
      platform,
      diagnostic,
    );
    const targetNodeBinDir = dirname(targetNodeExecPath);

    launcherDir = await mkdtemp(
      resolve(tempRoot, `cli-contract-example-bin-${options.runtimeVersion}-`),
    );
    await writeFile(
      resolve(launcherDir, "package.json"),
      `${JSON.stringify({
        name: "cli-contract-example-launcher",
        private: true,
      })}\n`,
    );

    const npmTool = resolveNpmCliScript({ env: baseEnv, platform });
    const npmEnv = buildIsolatedEnv([targetNodeBinDir], { baseEnv, platform });
    const npmArgs = [
      "install",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--package-lock=false",
      `file:${options.project}`,
    ];
    const installResult =
      npmTool.npmCliScript !== undefined
        ? runHostCommand(
            [targetNodeExecPath],
            [npmTool.npmCliScript, ...npmArgs],
            launcherDir,
            npmEnv,
            platform,
          )
        : runHostCommand(
            [npmTool.npmExecutable],
            npmArgs,
            launcherDir,
            npmEnv,
            platform,
          );
    if (installResult.error || installResult.status !== 0) {
      const detail =
        installResult.error?.message ??
        `${installResult.stderr}\n${installResult.stdout}`.trim();
      throw new Error(
        `npm failed to link local example package "file:${options.project}" (${installResult.status ?? installResult.signal}): ${detail}`,
      );
    }

    const binDir = resolve(launcherDir, "node_modules/.bin");
    const expectedLauncherPath = resolve(
      binDir,
      platform === "win32" ? `${commandName}.ps1` : commandName,
    );
    diagnostic.expectedLauncherPath = expectedLauncherPath;
    if (!existsSync(expectedLauncherPath)) {
      throw new Error(
        `Expected generated npm launcher was not created: ${expectedLauncherPath}`,
      );
    }

    const env = buildIsolatedEnv([binDir, targetNodeBinDir], {
      baseEnv,
      platform,
    });
    const requiredShells = probePlatformRequiredShells(platform, env);
    diagnostic.requiredShells = requiredShells
      .map((item) => `${item.shell} (${item.version})`)
      .join(", ");
    const probedShells = new Map<SupportedShell, ProbedShell>(
      requiredShells.map((item) => [item.shell, item]),
    );
    const currentLauncherDir = launcherDir;

    const launcher: InstalledExampleLauncher = {
      commandName,
      projectDir: options.project,
      entryPath,
      launcherDir: currentLauncherDir,
      binDir,
      expectedLauncherPath,
      runtimeVersion: options.runtimeVersion,
      targetNodeExecPath,
      targetNodeBinDir,
      env,
      platform,
      requiredShells,
      runInShell(commandLine, runOptions) {
        const shell = runOptions?.shell ?? primaryShell;
        const runEnv = runOptions?.extraEnv
          ? buildIsolatedEnv([binDir, targetNodeBinDir], {
              baseEnv,
              extraEnv: runOptions.extraEnv,
              platform,
            })
          : env;
        diagnostic.shell = shell;
        diagnostic.commandLine = commandLine;

        let probed = probedShells.get(shell);
        if (probed === undefined) {
          probed = probeRequiredShell(shell, env);
          probedShells.set(shell, probed);
        }
        diagnostic.shellVersion = probed.version;

        const invocation = resolveShellInvocation(shell, commandLine);
        const result = spawnSync(invocation.executable, [...invocation.args], {
          cwd: runOptions?.cwd ?? currentLauncherDir,
          env: runEnv,
          encoding: "utf8",
          timeout: runOptions?.timeoutMs ?? defaultShellTimeoutMs,
          input: runOptions?.stdin ?? "",
        });
        if (result.error) {
          throw new Error(
            `Shell "${shell}" (${probed.version}) failed executing ${JSON.stringify(commandLine)}: ${result.error.message} (stdout=${JSON.stringify(result.stdout ?? "")}, stderr=${JSON.stringify(result.stderr ?? "")})`,
          );
        }
        return {
          shell,
          shellVersion: probed.version,
          status: result.status,
          signal: result.signal,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      },
    };

    return await callback(launcher, diagnostic);
  } catch (error) {
    const formatted = formatDiagnosticSummary(
      platform,
      options.runtimeVersion,
      entryPath,
      diagnostic,
      error,
    );
    stderr.write(`${formatted}\n`);
    throw new Error(formatted, { cause: error });
  } finally {
    if (launcherDir !== undefined) {
      await rm(launcherDir, { recursive: true, force: true });
    }
  }
}

/**
 * Installs a local npm link to a prebuilt isolated example project inside an
 * adjacent temporary directory (`launcherDir`), runs `callback` with an
 * isolated PATH launcher, prints failure diagnostics if anything fails, and
 * removes `launcherDir` in `finally`.
 */
export async function withInstalledExampleCommand<T>(
  options: WithInstalledExampleCommandOptions,
  callback: (launcher: InstalledExampleLauncher) => Promise<T> | T,
): Promise<T> {
  return runWithInstalledLauncher(options, (launcher) => callback(launcher));
}

function assertShellResult(
  result: ShellExecutionResult,
  commandLine: string,
  expected: {
    readonly status: number;
    readonly stdout?: string;
    readonly stderr?: string;
  },
): void {
  if (result.signal !== null) {
    throw new Error(
      `${commandLine} terminated by signal: expected status ${expected.status}, got signal ${result.signal} (stdout=${JSON.stringify(result.stdout)}, stderr=${JSON.stringify(result.stderr)})`,
    );
  }
  if (result.status !== expected.status) {
    throw new Error(
      `${commandLine} exited with unexpected status: expected status ${expected.status}, got ${result.status} (stdout=${JSON.stringify(result.stdout)}, stderr=${JSON.stringify(result.stderr)})`,
    );
  }
  if (expected.stdout !== undefined && result.stdout !== expected.stdout) {
    throw new Error(
      `${commandLine} stdout mismatch: expected ${JSON.stringify(expected.stdout)}, got ${JSON.stringify(result.stdout)}`,
    );
  }
  if (expected.stderr !== undefined && result.stderr !== expected.stderr) {
    throw new Error(
      `${commandLine} stderr mismatch: expected ${JSON.stringify(expected.stderr)}, got ${JSON.stringify(result.stderr)}`,
    );
  }
}

function verifyShellCommandAndNode(
  launcher: InstalledExampleLauncher,
  diagnostic: DiagnosticState,
): void {
  for (const strayNode of ["node", "node.exe"]) {
    const candidate = resolve(launcher.binDir, strayNode);
    if (existsSync(candidate)) {
      throw new Error(
        `Unexpected node binary inside launcher bin directory would shadow target Node ${launcher.runtimeVersion}: ${candidate}`,
      );
    }
  }

  for (const required of launcher.requiredShells) {
    const commandLookupQuery = commandLookupStatement(
      required.shell,
      launcher.commandName,
    );
    const commandLookup = launcher.runInShell(commandLookupQuery, {
      shell: required.shell,
    });
    assertShellResult(commandLookup, commandLookupQuery, { status: 0 });
    diagnostic.actualLauncherPath = commandLookup.stdout.trim();
    verifyCommandResolution({
      commandName: launcher.commandName,
      resolvedPath: commandLookup.stdout,
      expectedLauncherPath: launcher.expectedLauncherPath,
      expectedEntryPath: launcher.entryPath,
      platform: launcher.platform,
    });

    const nodeLookupBase = commandLookupStatement(required.shell, "node");
    const nodeLookupQuery =
      required.shell === "pwsh"
        ? `${nodeLookupBase}; & node -p 'process.versions.node'`
        : `${nodeLookupBase} && node -p 'process.versions.node'`;
    const nodeLookup = launcher.runInShell(nodeLookupQuery, {
      shell: required.shell,
    });
    assertShellResult(nodeLookup, nodeLookupQuery, { status: 0 });
    const [resolvedNode = "", actualNodeVersion = ""] = nodeLookup.stdout
      .trim()
      .split(/\r?\n/u);
    diagnostic.actualNodeVersion = actualNodeVersion || "unknown";

    const actualNodeReal = realpathSync.native(resolvedNode);
    const expectedNodeReal = realpathSync.native(launcher.targetNodeExecPath);
    if (
      normalizePathForComparison(actualNodeReal, launcher.platform) !==
      normalizePathForComparison(expectedNodeReal, launcher.platform)
    ) {
      throw new Error(
        `Shell resolved unexpected node binary: expected ${expectedNodeReal}, got ${actualNodeReal}`,
      );
    }
    if (actualNodeVersion !== launcher.runtimeVersion) {
      throw new Error(
        `Shell selected unexpected Node version: expected ${launcher.runtimeVersion}, got ${actualNodeVersion}`,
      );
    }
  }
}

/**
 * Verifies the built private example via its npm-installed `user` command
 * inside every platform-required native shell, asserting command path
 * resolution, Node.js version, unpreloaded production behavior, formal help
 * `Examples` round-trip via `--require`, and the dropped-`--` counterexample.
 */
export async function verifyInstalledExampleCommand(
  options: WithInstalledExampleCommandOptions,
): Promise<void> {
  const stderr = options.stderr ?? process.stderr;
  const report = options.report ?? stderr;
  await runWithInstalledLauncher(options, async (launcher, diagnostic) => {
    verifyShellCommandAndNode(launcher, diagnostic);
    const cmd = launcher.commandName;

    // 1. Unpreloaded production invocations (no NODE_OPTIONS / --require).
    const rootHelp = launcher.runInShell(`${cmd} --help`);
    assertShellResult(rootHelp, `${cmd} --help`, { status: 0, stderr: "" });
    for (const token of [
      "Usage",
      `${cmd} <command>`,
      "Commands",
      "get",
      "logs",
      "validate",
    ]) {
      assert.ok(
        rootHelp.stdout.includes(token),
        `${cmd} --help missing expected text ${JSON.stringify(token)}; got ${JSON.stringify(rootHelp.stdout)}`,
      );
    }

    const getHelp = launcher.runInShell(`${cmd} get --help`);
    assertShellResult(getHelp, `${cmd} get --help`, { status: 0, stderr: "" });
    for (const token of [
      "Usage",
      `${cmd} get [--output <mode>] <id>`,
      "Examples",
    ]) {
      assert.ok(
        getHelp.stdout.includes(token),
        `${cmd} get --help missing expected text ${JSON.stringify(token)}; got ${JSON.stringify(getHelp.stdout)}`,
      );
    }

    const lookupFound = launcher.runInShell(`${cmd} get '--' alice`);
    assertShellResult(lookupFound, `${cmd} get '--' alice`, {
      status: 0,
      stdout: "User profile\nAlice\n",
      stderr: "",
    });

    const lookupFoundStructured = launcher.runInShell(
      `${cmd} get '--output=structured' '--' alice`,
    );
    assertShellResult(
      lookupFoundStructured,
      `${cmd} get '--output=structured' '--' alice`,
      { status: 0, stderr: "" },
    );
    assert.deepEqual(JSON.parse(lookupFoundStructured.stdout), {
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "data",
      variant: "found",
      data: { name: "Alice" },
    });

    const lookupNotFound = launcher.runInShell(`${cmd} get '--' bob`);
    assertShellResult(lookupNotFound, `${cmd} get '--' bob`, {
      status: 1,
      stdout: "",
      stderr: "User bob not found\n\nCheck the user identifier\n",
    });

    const lookupNotFoundStructured = launcher.runInShell(
      `${cmd} get '--output=structured' '--' bob`,
    );
    assertShellResult(
      lookupNotFoundStructured,
      `${cmd} get '--output=structured' '--' bob`,
      { status: 1, stdout: "" },
    );
    assert.deepEqual(JSON.parse(lookupNotFoundStructured.stderr), {
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "failure",
      variant: "notFound",
      data: { id: "bob" },
    });

    // 2. Formal help Examples extraction + --require capture across all platform shells.
    const captureDir = resolve(launcher.launcherDir, ".capture");
    const workDir = resolve(launcher.launcherDir, ".bait-work");
    await createGlobBaitDirectory(workDir);
    const captureHarness = await createArgvCaptureHarness(captureDir);

    const expectedUserExamples: readonly ExpectedHelpExample[] = [
      {
        label: "user-get-text",
        expectedRootName: cmd,
        expectedArgv: ["get", "--", "alice"],
        expectedStatus: 0,
        expectedStdout: "User profile\nAlice\n",
        expectedStderr: "",
      },
      {
        label: "user-get-structured",
        expectedRootName: cmd,
        expectedArgv: ["get", "--output=structured", "--", "alice"],
        expectedStatus: 0,
        expectedStderr: "",
        validateStdout(stdout) {
          assert.deepEqual(JSON.parse(stdout), {
            schemaVersion: "3",
            command: "lookup",
            outputMode: "structured",
            kind: "data",
            variant: "found",
            data: { name: "Alice" },
          });
        },
      },
    ];

    const summary = verifyHelpExamplesRoundTrip({
      launcher,
      requiredShells: launcher.requiredShells.map((item) => item.shell),
      helpCommandLine: `${cmd} get --help`,
      expectedExamples: expectedUserExamples,
      captureHarness,
      workDir,
    });

    // 3. Explicit counterexample: `user get alice` yields identical business output
    // and exit code, yet `--require` capture catches the missing `--` separator.
    const counterexampleCmd = `${cmd} get alice`;
    for (const required of launcher.requiredShells) {
      const prepared = captureHarness.prepareRun(launcher.env);
      const withoutSepResult = launcher.runInShell(counterexampleCmd, {
        shell: required.shell,
        cwd: workDir,
        extraEnv: prepared.extraEnv,
      });
      const capturedWithoutSep = verifyCapturedInvocation({
        label: "counterexample-no-separator",
        commandLine: counterexampleCmd,
        shell: required.shell,
        shellVersion: withoutSepResult.shellVersion,
        platform: launcher.platform,
        expectedRuntimeVersion: launcher.runtimeVersion,
        expectedEntryPath: launcher.entryPath,
        expectedArgv: ["get", "alice"],
        expectedStatus: 0,
        expectedStdout: "User profile\nAlice\n",
        expectedStderr: "",
        captureFile: prepared.captureFile,
        result: withoutSepResult,
      });
      assert.deepEqual(capturedWithoutSep.argv, ["get", "alice"]);

      assert.throws(
        () =>
          verifyCapturedInvocation({
            label: "counterexample-expected-separator",
            commandLine: counterexampleCmd,
            shell: required.shell,
            shellVersion: withoutSepResult.shellVersion,
            platform: launcher.platform,
            expectedRuntimeVersion: launcher.runtimeVersion,
            expectedEntryPath: launcher.entryPath,
            expectedArgv: ["get", "--", "alice"],
            expectedStatus: 0,
            expectedStdout: "User profile\nAlice\n",
            expectedStderr: "",
            captureFile: prepared.captureFile,
            result: withoutSepResult,
            counterexample: `${counterexampleCmd} omits '--' while returning identical stdout and exitCode=0`,
          }),
        /Captured argv mismatch: expectedArgv=\["get","--","alice"\].*actualArgv=\["get","alice"\]/,
      );
    }

    const shellReport = launcher.requiredShells
      .map((item) => `${item.shell} (${item.version})`)
      .join(", ");
    report.write(
      `Installed command verified [platform=${launcher.platform} (${osRelease()}), node=${launcher.runtimeVersion}, shells=${shellReport}, executedHelpCommands=${summary.executedCommandCount}, counterexamples=${launcher.requiredShells.length}]\n`,
    );
  });
}

/**
 * Builds an isolated multi-example CLI linked against the installed
 * `@boringparts/cli-contract` inside `options.project` and verifies formal
 * `--help` extraction, `--require` argv round-trip, and JSON fallback integrity
 * across all platform-required shells.
 */
export async function verifyControlledExampleShellRoundTrip(
  options: VerifyControlledExampleShellRoundTripOptions,
): Promise<void> {
  const tempRoot = options.tempRoot ?? tmpdir();
  const stderr = options.stderr ?? process.stderr;
  const report = options.report ?? stderr;
  const seed = options.seed ?? defaultShellRoundTripSeed;
  const probeDir = await mkdtemp(
    resolve(tempRoot, `cli-contract-shell-probe-${options.runtimeVersion}-`),
  );

  try {
    const sampled = generateFixedSeedProbeSamples(seed, 6);
    const allProbeSamples = [...controlledBoundaryExamples, ...sampled];
    await writeControlledProbePackage(
      probeDir,
      options.project,
      allProbeSamples,
      quotedRootBoundaryExamples,
    );

    let totalExecuted = 0;
    let totalJson = 0;
    let reportedShells: readonly ProbedShell[] = [];

    await runWithInstalledLauncher(
      {
        project: probeDir,
        runtimeVersion: options.runtimeVersion,
        commandName: "cli-probe",
        entryRelativePath: "bin/cli-probe.js",
        ...(options.targetNodeExecPath === undefined
          ? {}
          : { targetNodeExecPath: options.targetNodeExecPath }),
        tempRoot,
        ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
        stderr,
      },
      async (launcher, diagnostic) => {
        verifyShellCommandAndNode(launcher, diagnostic);
        reportedShells = launcher.requiredShells;
        const captureDir = resolve(launcher.launcherDir, ".capture");
        const workDir = resolve(launcher.launcherDir, ".bait-work");
        await createGlobBaitDirectory(workDir);
        const captureHarness = await createArgvCaptureHarness(captureDir);

        const summary = verifyHelpExamplesRoundTrip({
          launcher,
          requiredShells: launcher.requiredShells.map((item) => item.shell),
          helpCommandLine: "cli-probe --help",
          expectedExamples: toExpectedProbeExamples(
            "cli-probe",
            allProbeSamples,
          ),
          captureHarness,
          workDir,
        });
        totalExecuted += summary.executedCommandCount;
        totalJson += summary.verifiedJsonCount;
      },
    );

    await runWithInstalledLauncher(
      {
        project: probeDir,
        runtimeVersion: options.runtimeVersion,
        commandName: "123cli",
        entryRelativePath: "bin/123cli.js",
        ...(options.targetNodeExecPath === undefined
          ? {}
          : { targetNodeExecPath: options.targetNodeExecPath }),
        tempRoot,
        ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
        stderr,
      },
      async (launcher, diagnostic) => {
        verifyShellCommandAndNode(launcher, diagnostic);
        const captureDir = resolve(launcher.launcherDir, ".capture");
        const workDir = resolve(launcher.launcherDir, ".bait-work");
        await createGlobBaitDirectory(workDir);
        const captureHarness = await createArgvCaptureHarness(captureDir);

        const helpCommandLine =
          launcher.platform === "win32"
            ? "& '123cli' --help"
            : "'123cli' --help";
        const summary = verifyHelpExamplesRoundTrip({
          launcher,
          requiredShells: launcher.requiredShells.map((item) => item.shell),
          helpCommandLine,
          expectedExamples: toExpectedProbeExamples(
            "123cli",
            quotedRootBoundaryExamples,
          ),
          captureHarness,
          workDir,
        });
        totalExecuted += summary.executedCommandCount;
        totalJson += summary.verifiedJsonCount;
      },
    );

    const shellReport = reportedShells
      .map((item) => `${item.shell} (${item.version})`)
      .join(", ");
    report.write(
      `Shell round-trip verified [platform=${process.platform} (${osRelease()}), node=${options.runtimeVersion}, shells=${shellReport}, seed=0x${seed.toString(16)}, examples=${allProbeSamples.length + quotedRootBoundaryExamples.length}, executedCommands=${totalExecuted}, verifiedJsonFallbacks=${totalJson}]\n`,
    );
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

export interface PlatformShellReport {
  readonly platform: NodeJS.Platform;
  readonly release: string;
  readonly arch: string;
  readonly node: string;
  readonly execPath: string;
  readonly shells: readonly ProbedShell[];
}

export interface CollectPlatformShellReportOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly probeOptions?: ProbeShellOptions;
}

/**
 * Probes all platform-required native shells and returns structured OS,
 * Node.js runtime, and shell version metadata for CI diagnostics.
 */
export function collectPlatformShellReport(
  options: CollectPlatformShellReportOptions = {},
): PlatformShellReport {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const shells = probePlatformRequiredShells(
    platform,
    env,
    options.probeOptions,
  );
  return {
    platform,
    release: osRelease(),
    arch: process.arch,
    node: process.versions.node,
    execPath: process.execPath,
    shells,
  };
}

/**
 * CLI entrypoint for `report:shells`, emitting the probed shell report JSON
 * to stdout or diagnostics to stderr and returning a process exit code.
 */
export function runInstalledCommandCli(
  args: readonly string[] = process.argv.slice(2),
  io: {
    readonly stdout?: WritableOutput;
    readonly stderr?: WritableOutput;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly probeOptions?: ProbeShellOptions;
  } = {},
): number {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const normalizedArgs = args[0] === "--" ? args.slice(1) : args;
  if (normalizedArgs.length !== 1 || normalizedArgs[0] !== "--report-shells") {
    stderr.write("Usage: installed-command.ts --report-shells\n");
    return 2;
  }
  try {
    const report = collectPlatformShellReport({
      ...(io.platform === undefined ? {} : { platform: io.platform }),
      ...(io.env === undefined ? {} : { env: io.env }),
      ...(io.probeOptions === undefined
        ? {}
        : { probeOptions: io.probeOptions }),
    });
    stdout.write(`${JSON.stringify(report)}\n`);
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    stderr.write(`${detail}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = runInstalledCommandCli();
}
