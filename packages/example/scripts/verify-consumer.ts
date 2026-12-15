import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { release as osRelease, tmpdir } from "node:os";
import path, { basename, dirname, join, resolve } from "node:path";

import coreMetadata from "@boringparts/cli-contract/package.json" with { type: "json" };

import {
  verifyControlledExampleShellRoundTrip,
  verifyInstalledExampleCommand,
} from "./installed-command.ts";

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

interface Manifest {
  name: string;
  version?: string;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const exampleRoot = resolve(import.meta.dirname, "..");
const configPackage = "@cli-contract/tooling-config";
const corePackage = "@boringparts/cli-contract";

export async function verifyExample(
  packedTarball?: string,
  argv?: readonly string[],
  requestedNodeVersion?: string,
): Promise<void> {
  const example = await manifestAt(exampleRoot);
  if (!example.scripts)
    throw new TypeError("The example package has no scripts");
  const coreVersion = coreMetadata.version;
  if (typeof coreVersion !== "string")
    throw new Error("The public core package metadata has no version");
  if (packedTarball === undefined) verifyPublishedSource(coreVersion);
  const runtimeVersions = resolveTargetRuntimes(requestedNodeVersion);
  for (const runtimeVersion of runtimeVersions) {
    await verifyExampleOnRuntime(
      example,
      coreVersion,
      runtimeVersion,
      packedTarball,
      argv,
    );
  }
}

export function resolveTargetRuntimes(
  requestedNodeVersion?: string,
  options?: {
    readonly enginesNode?: string;
    readonly readWorkspaceRuntime?: () => string;
  },
): readonly string[] {
  if (requestedNodeVersion !== undefined) {
    if (!/^\d+\.\d+\.\d+$/.test(requestedNodeVersion)) {
      throw new Error(`Invalid --node-version value: ${requestedNodeVersion}`);
    }
    return [requestedNodeVersion];
  }
  const coreEngineRange = options?.enginesNode ?? coreMetadata.engines?.node;
  const minimumMatch = /^>=(\d+\.\d+\.\d+)$/.exec(coreEngineRange);
  if (minimumMatch === null || minimumMatch[1] === undefined) {
    throw new Error(
      `Public core package engines.node must use >=x.y.z lower bound, got ${coreEngineRange}`,
    );
  }
  const workspaceRuntime = (
    options?.readWorkspaceRuntime?.() ??
    runPnpmCommand(
      ["--workspace-root", "pkg", "get", "devEngines.runtime.version"],
      exampleRoot,
    )
  ).trim();
  if (!/^\d+\.\d+\.\d+$/.test(workspaceRuntime)) {
    throw new Error(
      `Root package.json devEngines.runtime.version must be an exact x.y.z version, got ${workspaceRuntime}`,
    );
  }
  return minimumMatch[1] === workspaceRuntime
    ? [minimumMatch[1]]
    : [minimumMatch[1], workspaceRuntime];
}

async function verifyExampleOnRuntime(
  example: Manifest,
  coreVersion: string,
  runtimeVersion: string,
  packedTarball?: string,
  argv?: readonly string[],
): Promise<void> {
  const replacements: Record<string, string> = {
    [corePackage]: packedTarball ? `file:${packedTarball}` : coreVersion,
  };
  const manifest = {
    ...example,
    engines: { node: `>=${runtimeVersion}` },
    devEngines: {
      runtime: {
        name: "node",
        version: runtimeVersion,
        onFail: "download",
      },
    },
    dependencies: await installedDependencies(
      example.dependencies,
      replacements,
    ),
    devDependencies: await installedDependencies(
      example.devDependencies,
      replacements,
    ),
  };

  const project = await mkdtemp(
    resolve(tmpdir(), `cli-contract-example-consumer-${runtimeVersion}-`),
  );
  const isolatedEnv = buildIsolatedEnv();
  let actualRuntime:
    | { readonly node: string; readonly execPath: string }
    | undefined;
  try {
    await writeFile(
      resolve(project, "package.json"),
      `${JSON.stringify(manifest)}\n`,
    );
    installIsolatedDependencies(project);
    actualRuntime = verifyTargetRuntimeVersion(
      project,
      runtimeVersion,
      isolatedEnv,
    );
    await verifyIsolatedPublicEntries(project, runtimeVersion, isolatedEnv);

    for (const directory of ["src", "test"]) {
      await cp(resolve(exampleRoot, directory), resolve(project, directory), {
        recursive: true,
      });
    }

    const tsconfig = showTsconfig(exampleRoot, "tsconfig.json");
    const buildTsconfig = showTsconfig(exampleRoot, "tsconfig.build.json");
    await writeFile(
      resolve(project, "tsconfig.json"),
      `${JSON.stringify({
        compilerOptions: {
          ...tsconfig.compilerOptions,
          customConditions: [],
        },
        include: ["src/**/*.ts", "test/**/*.ts"],
      })}\n`,
    );
    await writeFile(
      resolve(project, "tsconfig.build.json"),
      `${JSON.stringify({
        compilerOptions: {
          ...buildTsconfig.compilerOptions,
          customConditions: [],
        },
        include: ["src/**/*.ts"],
      })}\n`,
    );

    for (const task of ["typecheck", "build", "test", "test:e2e"]) {
      process.stderr.write(
        runPnpmCommand(["run", "--silent", task], project, {
          env: isolatedEnv,
        }),
      );
    }
    await verifyInstalledExampleCommand({
      project,
      runtimeVersion,
      targetNodeExecPath: actualRuntime.execPath,
      baseEnv: isolatedEnv,
      report: process.stdout,
    });
    await verifyControlledExampleShellRoundTrip({
      project,
      runtimeVersion,
      targetNodeExecPath: actualRuntime.execPath,
      baseEnv: isolatedEnv,
      report: process.stdout,
    });
    if (argv) {
      const prepared = prepareCommandSpawn(
        resolvePnpmCommand(),
        ["exec", "node", "dist/main.js", ...argv],
        { env: isolatedEnv },
      );
      const result = spawnSync(prepared.file, [...prepared.args], {
        cwd: project,
        env: isolatedEnv,
        shell: prepared.shell,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(
          `The example process exited with status ${result.status ?? "unknown"}`,
        );
    }
  } catch (error) {
    process.stderr.write(
      `Example consumer context: platform=${process.platform} (${osRelease()}), targetNode=${runtimeVersion}, actualNode=${actualRuntime?.node ?? "unresolved"}, source=${packedTarball ?? "published"}, project=${project}\n`,
    );
    throw error;
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

function verifyTargetRuntimeVersion(
  project: string,
  expectedRuntime: string,
  isolatedEnv: NodeJS.ProcessEnv,
): { readonly node: string; readonly execPath: string } {
  const raw = runPnpmCommand(
    [
      "exec",
      "node",
      "-p",
      "JSON.stringify({ node: process.versions.node, execPath: process.execPath })",
    ],
    project,
    { env: isolatedEnv },
  ).trim();
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    typeof parsed.node !== "string" ||
    typeof parsed.execPath !== "string" ||
    parsed.execPath.length === 0
  ) {
    throw new Error(`Invalid isolated runtime probe output: ${raw}`);
  }
  if (parsed.node !== expectedRuntime) {
    throw new Error(
      `Expected isolated Node.js ${expectedRuntime}, got ${parsed.node}`,
    );
  }
  return { node: parsed.node, execPath: parsed.execPath };
}

async function verifyIsolatedPublicEntries(
  project: string,
  expectedRuntime: string,
  isolatedEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const packageJsonPath = realpathSync(resolve(project, "package.json"));
  const nodeModulesDir = realpathSync(resolve(project, "node_modules"));
  const installedRoot = realpathSync(
    resolve(project, "node_modules/@boringparts/cli-contract"),
  );

  const probeScript = `
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [anchorFile, expectedRoot, expectedRuntime] = process.argv.slice(1);
assert.equal(process.versions.node, expectedRuntime);
const anchorUrl = pathToFileURL(anchorFile).href;
const specifiers = [
  "@boringparts/cli-contract",
  "@boringparts/cli-contract/node",
  "@boringparts/cli-contract/testing",
  "@boringparts/cli-contract/package.json",
];
const resolved = Object.fromEntries(
  specifiers.map((specifier) => [
    specifier,
    realpathSync(fileURLToPath(import.meta.resolve(specifier, anchorUrl))),
  ]),
);
for (const [specifier, target] of Object.entries(resolved)) {
  const fromRoot = relative(expectedRoot, target);
  if (
    fromRoot === "" ||
    isAbsolute(fromRoot) ||
    fromRoot === ".." ||
    fromRoot.startsWith(\`..\${sep}\`)
  ) {
    throw new Error(\`Public entry \${specifier} escaped isolated install: \${target}\`);
  }
}
const requireFromTesting = createRequire(pathToFileURL(resolved["@boringparts/cli-contract/testing"]));
assert.equal(
  realpathSync(requireFromTesting.resolve("@boringparts/cli-contract")),
  resolved["@boringparts/cli-contract"],
  "Testing subpath and consumer must resolve to the same core instance",
);

const core = await import(pathToFileURL(resolved["@boringparts/cli-contract"]).href);
const nodeEntry = await import(pathToFileURL(resolved["@boringparts/cli-contract/node"]).href);
const testing = await import(pathToFileURL(resolved["@boringparts/cli-contract/testing"]).href);
assert.equal(typeof core.defineCli, "function");
assert.equal(typeof nodeEntry.nodeCliOutput, "function");
assert.equal(typeof testing.runCliScenario, "function");

const schema = {
  "~standard": {
    version: 1,
    vendor: "smoke",
    validate: (value) => ({ value }),
    jsonSchema: {
      input: () => ({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {},
        additionalProperties: false,
      }),
      output: () => ({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {},
        additionalProperties: false,
      }),
    },
  },
};
const cli = core.defineCli()({
  root: "ping",
  help: core.helpCapability({
    wording: {
      outputModePlaceholder: "mode",
      choicesAndDefault: "{usage} (choices: {choices}; default: {value})",
    },
  }),
  usageFailureExitCode: 64,
  commands: {
    ping: {
      kind: "rootCommand",
      name: "ping",
      description: "Ping",
      input: schema,
      outputs: ({ atomic }) => ({
        modes: {
          structured: atomic({
            success: { kind: "completion" },
            failures: {},
            handler: ({ outcome }) => outcome.completion(),
          }).structured({ description: "Structured" }),
        },
      }),
    },
  },
});
const observation = await testing.runCliScenario(cli, {
  argv: [],
  dependencies: undefined,
});
assert.equal(observation.termination.exitCode, 0);
process.stdout.write(resolved["@boringparts/cli-contract/testing"]);
`;
  const testingEntry = runPnpmCommand(
    [
      "exec",
      "node",
      "--input-type=module",
      "-e",
      probeScript,
      packageJsonPath,
      installedRoot,
      expectedRuntime,
    ],
    project,
    { env: isolatedEnv },
  ).trim();
  if (!isPathWithinDirectory(nodeModulesDir, testingEntry)) {
    throw new Error(
      `Resolved testing entry escaped isolated node_modules: ${testingEntry}`,
    );
  }

  const sideEffectFreeScript = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const [anchorFile, forbiddenTestingPath, expectedRuntime] = process.argv.slice(1);
assert.equal(process.versions.node, expectedRuntime);
const anchorUrl = pathToFileURL(anchorFile).href;
const forbiddenUrl = pathToFileURL(forbiddenTestingPath).href;

registerHooks({
  load(url, context, nextLoad) {
    if (url === forbiddenUrl) {
      throw new Error(\`Unexpected load of testing subpath: \${url}\`);
    }
    return nextLoad(url, context);
  },
});

const core = await import(import.meta.resolve("@boringparts/cli-contract", anchorUrl));
const nodeEntry = await import(import.meta.resolve("@boringparts/cli-contract/node", anchorUrl));
assert.equal(typeof core.defineCli, "function");
assert.equal(typeof nodeEntry.nodeCliOutput, "function");
`;
  runPnpmCommand(
    [
      "exec",
      "node",
      "--input-type=module",
      "-e",
      sideEffectFreeScript,
      packageJsonPath,
      testingEntry,
      expectedRuntime,
    ],
    project,
    { env: isolatedEnv },
  );
}

function showTsconfig(
  cwd: string,
  configFile: string,
): { readonly compilerOptions: Record<string, unknown> } {
  const tsc = resolveTscCommand(cwd);
  const raw = assertSucceededCommand(
    tsc,
    ["--showConfig", "-p", configFile],
    executePreparedCommand(tsc, ["--showConfig", "-p", configFile], cwd),
  );
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !isRecord(parsed.compilerOptions)) {
    throw new Error(`Invalid tsc --showConfig output for ${configFile}`);
  }
  return { compilerOptions: { ...parsed.compilerOptions } };
}

export function parseTagNames(output: string): ReadonlySet<string> {
  return new Set(
    output
      .split(/\r?\n/)
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0),
  );
}

function verifyPublishedSource(version: string): void {
  const modifiedExample = runDirectCommand(
    "git",
    ["status", "--porcelain", "--untracked-files=all", "--", "."],
    exampleRoot,
  );
  if (modifiedExample.trim().length > 0) {
    throw new Error(
      "Post-publish example acceptance requires the example package to match the published source; run from a clean workspace at the corresponding native Changesets package tag",
    );
  }

  const tagsAtHead = parseTagNames(
    runDirectCommand("git", ["tag", "--points-at", "HEAD"], exampleRoot),
  );
  const requiredTag = `${corePackage}@${version}`;
  if (!tagsAtHead.has(requiredTag)) {
    throw new Error(
      `Post-publish example acceptance requires HEAD at the corresponding native Changesets package tag: ${requiredTag}`,
    );
  }
}

async function manifestAt(directory: string): Promise<Manifest> {
  const value: unknown = JSON.parse(
    await readFile(resolve(directory, "package.json"), "utf8"),
  );
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    (value.version !== undefined && typeof value.version !== "string") ||
    (value.type !== undefined && typeof value.type !== "string") ||
    (value.scripts !== undefined && !isStringRecord(value.scripts)) ||
    (value.dependencies !== undefined && !isStringRecord(value.dependencies)) ||
    (value.devDependencies !== undefined &&
      !isStringRecord(value.devDependencies))
  ) {
    throw new TypeError(`Invalid package metadata: ${directory}`);
  }
  return {
    ...value,
    name: value.name,
    ...(value.scripts === undefined ? {} : { scripts: value.scripts }),
    ...(value.version === undefined ? {} : { version: value.version }),
    ...(value.type === undefined ? {} : { type: value.type }),
    ...(value.dependencies === undefined
      ? {}
      : { dependencies: value.dependencies }),
    ...(value.devDependencies === undefined
      ? {}
      : { devDependencies: value.devDependencies }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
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
 * Resolves `typescript` (or `typescript-7`) `tsc` JS entry via exported `package.json`
 * metadata so TypeScript 7's restricted `exports` map and Windows `.cmd` shims are handled cleanly.
 */
export function resolveTscCommand(
  projectDirectory: string,
  execPath: string = process.execPath,
): readonly [string, string] {
  const projectRequire = createRequire(
    resolve(projectDirectory, "package.json"),
  );
  const candidates = ["typescript", "typescript-7"] as const;
  let lastError: unknown;
  for (const source of ["local", "require"] as const) {
    for (const packageName of candidates) {
      let packageJsonPath: string;
      if (source === "local") {
        const localPath = resolve(
          projectDirectory,
          "node_modules",
          packageName,
          "package.json",
        );
        if (!isExistingFile(localPath)) continue;
        packageJsonPath = localPath;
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
      const manifest: unknown = JSON.parse(
        readFileSync(packageJsonPath, "utf8"),
      );
      if (!isRecord(manifest)) {
        throw new Error(`Invalid ${packageName} package.json`);
      }
      const binField = manifest.bin;
      const relativeBin =
        typeof binField === "string"
          ? binField
          : isRecord(binField) && typeof binField.tsc === "string"
            ? binField.tsc
            : undefined;
      if (relativeBin === undefined) {
        throw new Error(`${packageName} package.json does not declare bin tsc`);
      }
      return [execPath, resolve(dirname(packageJsonPath), relativeBin)];
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(
        `Could not resolve typescript or typescript-7 from ${projectDirectory}`,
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

function executePreparedCommand(
  command: CommandTuple,
  args: readonly string[],
  cwd: string,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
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

function runPnpmCommand(
  args: readonly string[],
  cwd: string,
  options?: { readonly env?: NodeJS.ProcessEnv },
): string {
  const pnpm = resolvePnpmCommand();
  const output = executePreparedCommand(pnpm, args, cwd, options);
  return assertSucceededCommand(pnpm, args, output);
}

function runDirectCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  const output = executePreparedCommand([command], args, cwd);
  return assertSucceededCommand([command], args, output);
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

async function installedDependencies(
  dependencies: Readonly<Record<string, string>> = {},
  replacements: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.keys(dependencies)
      .filter((name) => name !== configPackage)
      .map(async (name) => {
        const replacement = replacements[name];
        if (replacement) return [name, replacement] as const;
        const installed = await manifestAt(
          resolve(exampleRoot, "node_modules", name),
        );
        if (!installed.version)
          throw new Error(
            `Cannot determine the installed dependency version: ${name}`,
          );
        return [
          name,
          installed.name === name
            ? installed.version
            : `npm:${installed.name}@${installed.version}`,
        ] as const;
      }),
  );
  return Object.fromEntries(entries);
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  const values = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const separator = values.indexOf("--");
  const args = separator === -1 ? values : values.slice(0, separator);
  const cliArgs = separator === -1 ? [] : values.slice(separator + 1);
  let packedTarball: string | undefined;
  let published = false;
  let requestedNodeVersion: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--tarball") {
      const target = args[++index];
      if (!target || packedTarball !== undefined) {
        throw new Error(
          "Usage: release:verify -- --tarball <tgz> [--node-version <x.y.z>], or verify:published [--node-version <x.y.z>] [-- <CLI args>]",
        );
      }
      packedTarball = resolve(target);
    } else if (arg === "--published") {
      published = true;
    } else if (arg === "--node-version") {
      const version = args[++index];
      if (!version || requestedNodeVersion !== undefined) {
        throw new Error(
          "Usage: release:verify -- --tarball <tgz> [--node-version <x.y.z>], or verify:published [--node-version <x.y.z>] [-- <CLI args>]",
        );
      }
      requestedNodeVersion = version;
    } else {
      throw new Error(
        "Usage: release:verify -- --tarball <tgz> [--node-version <x.y.z>], or verify:published [--node-version <x.y.z>] [-- <CLI args>]",
      );
    }
  }
  if ((!packedTarball && !published) || (packedTarball && published))
    throw new Error(
      "Usage: release:verify -- --tarball <tgz> [--node-version <x.y.z>], or verify:published [--node-version <x.y.z>] [-- <CLI args>]",
    );
  await verifyExample(
    packedTarball,
    published ? cliArgs : undefined,
    requestedNodeVersion,
  );
}
