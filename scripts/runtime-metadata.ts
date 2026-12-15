import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { release as osRelease } from "node:os";
import path, { basename, dirname, join, resolve } from "node:path";

export type CommandTuple = readonly [string, ...string[]];

export interface ResolveCommandOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
}

export interface PreparedCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly shell: false;
  readonly windowsVerbatimArguments: boolean;
}

export interface CommandOutput {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
}

export interface PathBoundaryApi {
  relative(from: string, to: string): string;
  isAbsolute(filePath: string): boolean;
  readonly sep: string;
}

export interface RuntimeMetadata {
  readonly expectedEnginesNode: string;
  readonly minimumRuntime: string;
  readonly minimumMajor: string;
  readonly minimumNodeTypes: string;
  readonly workspaceRuntime: string;
  readonly workspaceMajor: string;
  readonly workspaceNodeTypes: string;
}

/**
 * Derives the promised minimum Node runtime, workspace baseline Node runtime,
 * and corresponding `@types/node` specifiers from package metadata without
 * hardcoding version literals or crossing workspace package boundaries directly.
 */
export async function readRuntimeMetadata(
  repositoryRoot: string,
  corePackage: string,
): Promise<RuntimeMetadata> {
  const publicRuntime = parseJsonObject(
    runPnpmCommand(
      [
        "--silent",
        "--filter",
        corePackage,
        "exec",
        "node",
        "-p",
        "JSON.stringify({ enginesNode: require(process.argv[1]).engines.node, nodeTypes: require('@types/node/package.json').version })",
        `${corePackage}/package.json`,
      ],
      repositoryRoot,
    ),
    `${corePackage} runtime metadata`,
  );
  const expectedEnginesNode = requiredString(
    publicRuntime,
    "enginesNode",
    `${corePackage} runtime metadata`,
  );
  const minimumMatch = /^>=((\d+)\.\d+\.\d+)$/.exec(expectedEnginesNode);
  if (
    minimumMatch === null ||
    minimumMatch[1] === undefined ||
    minimumMatch[2] === undefined
  ) {
    throw new Error(
      `${corePackage} engines.node must use >=x.y.z lower bound, got ${expectedEnginesNode}`,
    );
  }
  const minimumRuntime = minimumMatch[1];
  const minimumMajor = minimumMatch[2];

  // Resolve the package's installed types before leaving the workspace's catalogs.
  const minimumNodeTypes = requiredString(
    publicRuntime,
    "nodeTypes",
    `${corePackage} runtime metadata`,
  );

  const workspaceRuntime = runPnpmCommand(
    ["--workspace-root", "pkg", "get", "devEngines.runtime.version"],
    repositoryRoot,
  ).trim();
  const workspaceMatch = /^(\d+)\.\d+\.\d+$/.exec(workspaceRuntime);
  if (workspaceMatch === null || workspaceMatch[1] === undefined) {
    throw new Error(
      `Root package.json devEngines.runtime.version must be an exact x.y.z version, got ${workspaceRuntime}`,
    );
  }
  const workspaceMajor = workspaceMatch[1];
  if (minimumRuntime === workspaceRuntime || minimumMajor === workspaceMajor) {
    throw new Error(
      `Minimum promised runtime (${minimumRuntime}) and workspace baseline (${workspaceRuntime}) must have distinct versions and majors`,
    );
  }

  const installedRootNodeTypes = parseJsonObject(
    await readFile(
      resolve(repositoryRoot, "node_modules/@types/node/package.json"),
      "utf8",
    ),
    "root installed @types/node package.json",
  );
  const workspaceNodeTypes = requiredString(
    installedRootNodeTypes,
    "version",
    "root installed @types/node package.json",
  );
  if (!workspaceNodeTypes.startsWith(`${workspaceMajor}.`)) {
    throw new Error(
      `Root installed @types/node (${workspaceNodeTypes}) does not match workspace baseline Node major ${workspaceMajor}`,
    );
  }

  return {
    expectedEnginesNode,
    minimumRuntime,
    minimumMajor,
    minimumNodeTypes,
    workspaceRuntime,
    workspaceMajor,
    workspaceNodeTypes,
  };
}

export function parseJsonObject(
  text: string,
  context: string,
): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${context} is not valid JSON`);
  }
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  return value;
}

export function requiredString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  context: string,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`${context} is missing string field ${key}`);
  }
  return value;
}

export function requiredRecord(
  record: Readonly<Record<string, unknown>>,
  key: string,
  context: string,
): Readonly<Record<string, unknown>> {
  const value = record[key];
  if (!isRecord(value)) {
    throw new Error(`${context} is missing object field ${key}`);
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks whether `candidate` resolves strictly inside `directory` using the
 * supplied path semantics (`path.posix`, `path.win32`, or native `node:path`).
 */
export function isPathWithinDirectory(
  directory: string,
  candidate: string,
  pathApi: PathBoundaryApi = path,
): boolean {
  const fromDirectory = pathApi.relative(directory, candidate);
  return (
    fromDirectory !== "" &&
    !pathApi.isAbsolute(fromDirectory) &&
    !fromDirectory.startsWith(`..${pathApi.sep}`) &&
    fromDirectory !== ".."
  );
}

function envValueCaseInsensitive(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const exact = env[name];
  if (exact !== undefined) return exact;
  const upperName = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperName && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function pathDirectories(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): readonly string[] {
  const raw =
    platform === "win32" ? envValueCaseInsensitive(env, "PATH") : env.PATH;
  if (raw === undefined || raw.length === 0) return [];
  const separator = platform === "win32" ? ";" : ":";
  return raw
    .split(separator)
    .map((entry) => {
      const trimmed = entry.trim();
      if (
        platform === "win32" &&
        trimmed.startsWith('"') &&
        trimmed.endsWith('"') &&
        trimmed.length >= 2
      ) {
        return trimmed.slice(1, -1);
      }
      return trimmed;
    })
    .filter((entry) => entry.length > 0);
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = envValueCaseInsensitive(env, "PATHEXT");
  if (raw === undefined || raw.trim() === "") {
    return [".COM", ".EXE", ".BAT", ".CMD"];
  }
  const extensions = raw
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return extensions.length > 0 ? extensions : [".COM", ".EXE", ".BAT", ".CMD"];
}

function findExecutableInDirectory(
  directory: string,
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "win32") {
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch {
      return undefined;
    }
    const extensions = windowsPathExtensions(env);
    const lowerName = name.toLowerCase();
    const candidates = extensions.some((ext) =>
      lowerName.endsWith(ext.toLowerCase()),
    )
      ? [lowerName]
      : extensions.map((ext) => `${lowerName}${ext.toLowerCase()}`);
    for (const candidateLower of candidates) {
      const match = entries.find(
        (entry) => entry.toLowerCase() === candidateLower,
      );
      if (match === undefined) continue;
      const fullPath = join(directory, match);
      if (isExistingFile(fullPath)) return fullPath;
    }
    return undefined;
  }

  const candidate = join(directory, name);
  if (!isExistingFile(candidate)) return undefined;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

function isPnpmExecutable(filePath: string): boolean {
  const base = basename(filePath).toLowerCase();
  return (
    base === "pnpm" ||
    base === "pnpm.cjs" ||
    base === "pnpm.js" ||
    base === "pnpm.mjs" ||
    base === "pnpm.exe" ||
    base === "pnpm.cmd" ||
    base === "pnpm.bat"
  );
}

/**
 * Resolves how to invoke pnpm across Linux, macOS, and Windows without shell wrappers.
 */
export function resolvePnpmCommand(
  options?: ResolveCommandOptions,
): CommandTuple {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const execPath = options?.execPath ?? process.execPath;

  const npmExecPath =
    platform === "win32"
      ? envValueCaseInsensitive(env, "npm_execpath")
      : env.npm_execpath;
  if (
    npmExecPath !== undefined &&
    isPnpmExecutable(npmExecPath) &&
    isExistingFile(npmExecPath)
  ) {
    return /\.(c|m)?js$/i.test(npmExecPath)
      ? [execPath, npmExecPath]
      : [npmExecPath];
  }

  for (const directory of pathDirectories(env, platform)) {
    const found = findExecutableInDirectory(directory, "pnpm", platform, env);
    if (found !== undefined) return [found];
  }

  return ["pnpm"];
}

/**
 * Resolves a package's `bin` JS entry via exported `package.json` metadata
 * (compatible with packages like TypeScript 7 whose `exports` omit `./bin/*`).
 */
export function resolvePackageBinCommand(
  projectDirectory: string,
  packageNames: readonly string[],
  binName: string,
  execPath: string = process.execPath,
): readonly [string, string] {
  const projectRequire = createRequire(
    resolve(projectDirectory, "package.json"),
  );
  let lastError: unknown;
  for (const source of ["local", "require"] as const) {
    for (const packageName of packageNames) {
      let packageJsonPath: string;
      if (source === "local") {
        const localPackageJson = resolve(
          projectDirectory,
          "node_modules",
          packageName,
          "package.json",
        );
        if (!isExistingFile(localPackageJson)) continue;
        packageJsonPath = localPackageJson;
      } else {
        try {
          packageJsonPath = projectRequire.resolve(
            `${packageName}/package.json`,
          );
        } catch (error) {
          lastError = error;
          continue;
        }
      }
      const manifest = parseJsonObject(
        readFileSync(packageJsonPath, "utf8"),
        `${packageName} package.json`,
      );
      const binField = manifest.bin;
      const relativeBin =
        typeof binField === "string"
          ? binField
          : isRecord(binField) && typeof binField[binName] === "string"
            ? binField[binName]
            : undefined;
      if (relativeBin === undefined) {
        throw new Error(
          `${packageName} package.json does not declare bin ${binName}`,
        );
      }
      return [execPath, resolve(dirname(packageJsonPath), relativeBin)];
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(
        `Could not resolve any of [${packageNames.join(", ")}] from ${projectDirectory}`,
      );
}

export function resolveTscCommand(
  projectDirectory: string,
  execPath: string = process.execPath,
): readonly [string, string] {
  return resolvePackageBinCommand(
    projectDirectory,
    ["typescript", "typescript-7"],
    "tsc",
    execPath,
  );
}

function quoteWindowsCmdArgument(argument: string): string {
  if (!/["%!]/.test(argument)) {
    return `"${argument.replace(/(\\*)$/, "$1$1")}"`;
  }
  const crtQuoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return crtQuoted.replace(/([()[\]%!^"`<>&|;, *?=])/g, "^$1");
}

/**
 * Prepares a command tuple for `spawnSync` without shell word-splitting, wrapping
 * Windows `.cmd`/`.bat` shims via `cmd.exe /d /s /c` with verbatim arguments.
 */
export function prepareCommandSpawn(
  command: CommandTuple,
  args: readonly string[],
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
  },
): PreparedCommand {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const [executable, ...prefixArgs] = command;
  const combinedArgs = [...prefixArgs, ...args];

  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    const comspec = envValueCaseInsensitive(env, "ComSpec") ?? "cmd.exe";
    const quotedExecutable = `"${executable.replaceAll('"', "")}"`;
    const commandLine = [
      quotedExecutable,
      ...combinedArgs.map(quoteWindowsCmdArgument),
    ].join(" ");
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }

  return {
    file: executable,
    args: combinedArgs,
    shell: false,
    windowsVerbatimArguments: false,
  };
}

/**
 * Builds an environment for isolated consumer projects by preserving `PATH`/`Path`
 * casing and stripping workspace-injected `NODE_PATH` and package variables.
 */
export function buildIsolatedEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "NODE_PATH" ||
      upper === "PNPM_PACKAGE_NAME" ||
      upper === "INIT_CWD" ||
      upper === "NPM_EXECPATH" ||
      upper === "NPM_NODE_EXECPATH" ||
      upper === "NPM_COMMAND" ||
      upper.startsWith("NPM_PACKAGE_") ||
      upper.startsWith("NPM_LIFECYCLE_")
    ) {
      continue;
    }
    isolated[key] = value;
  }
  return isolated;
}

export function executePreparedCommand(
  command: CommandTuple,
  args: readonly string[],
  cwd: string,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly maxBuffer?: number;
  },
): CommandOutput {
  const prepared = prepareCommandSpawn(command, args, {
    ...(options?.platform === undefined ? {} : { platform: options.platform }),
    ...(options?.env === undefined ? {} : { env: options.env }),
  });
  const result = spawnSync(prepared.file, [...prepared.args], {
    cwd,
    encoding: "utf8",
    shell: prepared.shell,
    windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    ...(options?.env === undefined ? {} : { env: options.env }),
    ...(options?.maxBuffer === undefined
      ? {}
      : { maxBuffer: options.maxBuffer }),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function assertSucceededCommand(
  command: CommandTuple,
  args: readonly string[],
  output: CommandOutput,
): string {
  if (output.error !== undefined) throw output.error;
  if (output.status !== 0) {
    throw new Error(
      `${basename(command[0])} ${args.join(" ")} failed (${output.status ?? "unknown status"}, platform=${process.platform} ${osRelease()}, node=${process.versions.node})\n${output.stderr}\n${output.stdout}`,
    );
  }
  return output.stdout;
}

export function runPnpmCommand(
  args: readonly string[],
  cwd: string,
  options?: { readonly env?: NodeJS.ProcessEnv },
): string {
  const pnpm = resolvePnpmCommand();
  const output = executePreparedCommand(pnpm, args, cwd, options);
  return assertSucceededCommand(pnpm, args, output);
}

export function runTscCommand(
  projectDirectory: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv },
): string {
  const command = resolveTscCommand(projectDirectory);
  const output = executePreparedCommand(
    command,
    args,
    projectDirectory,
    options,
  );
  return assertSucceededCommand(command, args, output);
}

export function captureTscCommand(
  projectDirectory: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv },
): CommandOutput {
  const command = resolveTscCommand(projectDirectory);
  const output = executePreparedCommand(
    command,
    args,
    projectDirectory,
    options,
  );
  if (output.error !== undefined) throw output.error;
  return output;
}

/**
 * Installs dependencies in an isolated temporary project, preferring `--offline`
 * first and falling back to `--prefer-offline` if offline resolution fails.
 */
export function installIsolatedDependencies(
  projectDirectory: string,
  runner?: (
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => CommandOutput,
): void {
  const pnpm = resolvePnpmCommand();
  const isolatedEnv = buildIsolatedEnv();
  const execute =
    runner ??
    ((args, cwd, env) => executePreparedCommand(pnpm, args, cwd, { env }));

  const offlineArgs = ["install", "--ignore-scripts", "--offline"];
  const offlineResult = execute(offlineArgs, projectDirectory, isolatedEnv);
  if (offlineResult.error === undefined && offlineResult.status === 0) {
    return;
  }

  const fallbackArgs = ["install", "--ignore-scripts", "--prefer-offline"];
  const fallbackResult = execute(fallbackArgs, projectDirectory, isolatedEnv);
  assertSucceededCommand(pnpm, fallbackArgs, fallbackResult);
}
