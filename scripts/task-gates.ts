import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type TaskGate = "check" | "check:heavy" | "check:full" | "fix";

type ScriptRole =
  | "quality:light"
  | "quality:heavy"
  | "quality:entry"
  | "work:development"
  | "work:repair"
  | "work:release"
  | "work:preparation"
  | "work:lifecycle"
  | "work:on-demand";

export type TurboTask = {
  readonly name: string;
  readonly fullName: string;
  readonly packageName: string;
  readonly tags: readonly string[];
  readonly executable: boolean;
  readonly script?: string;
  readonly role?: ScriptRole;
};

type GateLayer = {
  readonly role: "quality:light" | "quality:heavy" | "work:repair";
  readonly label: string;
};

type CommandResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
};

const turboTaskQuery =
  "{ packages { items { name tasks { items { name fullName tags script command } } } } }";

const validRoles = new Set<ScriptRole>([
  "quality:light",
  "quality:heavy",
  "quality:entry",
  "work:development",
  "work:repair",
  "work:release",
  "work:preparation",
  "work:lifecycle",
  "work:on-demand",
]);

const publicGateNames = new Set<TaskGate>([
  "check",
  "check:heavy",
  "check:full",
  "fix",
]);

const defaultEntryCommand = "node --conditions=source scripts/task-gates.ts";
const maxTurboOutputBytes = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function report(message: string): void {
  process.stderr.write(`${message}\n`);
}

export type TurboCommand = readonly [string, ...string[]];

export type ResolveTurboCommandOptions = {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
};

export type PreparedCommand = {
  readonly file: string;
  readonly args: readonly string[];
  readonly shell: false;
  readonly windowsVerbatimArguments: boolean;
};

function envValueCaseInsensitive(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const exact = env[name];
  if (exact !== undefined) {
    return exact;
  }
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

/**
 * Splits `PATH` (or Windows `Path`) entries using the target platform delimiter
 * and strips outer quotes from Windows entries.
 */
export function pathDirectories(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): readonly string[] {
  const raw =
    platform === "win32" ? envValueCaseInsensitive(env, "PATH") : env.PATH;
  if (raw === undefined || raw.length === 0) {
    return [];
  }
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
      if (match === undefined) {
        continue;
      }
      const fullPath = join(directory, match);
      if (isExistingFile(fullPath)) {
        return fullPath;
      }
    }
    return undefined;
  }

  const candidate = join(directory, name);
  if (!isExistingFile(candidate)) {
    return undefined;
  }
  try {
    accessSync(candidate, fsConstants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

function findExecutableInDirectories(
  directories: readonly string[],
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  for (const directory of directories) {
    const found = findExecutableInDirectory(directory, name, platform, env);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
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
 * Resolves how to invoke Turbo for a workspace across Linux, macOS, and Windows.
 */
export function resolveTurboCommand(
  cwd: string,
  options?: ResolveTurboCommandOptions,
): TurboCommand {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const execPath = options?.execPath ?? process.execPath;

  try {
    const workspaceRequire = createRequire(resolve(cwd, "package.json"));
    const turboScript = workspaceRequire.resolve("turbo/bin/turbo");
    if (isExistingFile(turboScript)) {
      return [execPath, turboScript];
    }
  } catch {
    // Fall back to local .bin or PATH lookup when turbo is not installed locally.
  }

  const localBinTurbo = findExecutableInDirectories(
    [resolve(cwd, "node_modules", ".bin")],
    "turbo",
    platform,
    env,
  );
  if (localBinTurbo !== undefined) {
    return [localBinTurbo];
  }

  const searchDirs = pathDirectories(env, platform);
  const pathTurbo = findExecutableInDirectories(
    searchDirs,
    "turbo",
    platform,
    env,
  );
  if (pathTurbo !== undefined) {
    return [pathTurbo];
  }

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
      ? [execPath, npmExecPath, "exec", "turbo"]
      : [npmExecPath, "exec", "turbo"];
  }

  const pathPnpm = findExecutableInDirectories(
    searchDirs,
    "pnpm",
    platform,
    env,
  );
  if (pathPnpm !== undefined) {
    return [pathPnpm, "exec", "turbo"];
  }

  return ["turbo"];
}

function quoteWindowsCmdArgument(argument: string): string {
  // Without quotes or env-expansion tokens, double-quoting keeps spaces and query braces literal across cmd /c and .cmd %*.
  if (!/["%!]/.test(argument)) {
    return `"${argument.replace(/(\\*)$/, "$1$1")}"`;
  }
  const crtQuoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return crtQuoted.replace(/([()[\]%!^"`<>&|;, *?=])/g, "^$1");
}

/**
 * Prepares a resolved Turbo command for safe execution without shell word-splitting.
 */
export function prepareTurboSpawn(
  command: TurboCommand,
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
    // Node.js rejects direct .cmd/.bat spawns with EINVAL when shell is false; wrap via cmd.exe /d /s /c with verbatim arguments.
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

function runCaptured(
  cwd: string,
  args: readonly string[],
  command?: TurboCommand,
): CommandResult {
  const prepared = prepareTurboSpawn(command ?? resolveTurboCommand(cwd), args);
  const result = spawnSync(prepared.file, [...prepared.args], {
    cwd,
    encoding: "utf8",
    maxBuffer: maxTurboOutputBytes,
    shell: prepared.shell,
    windowsVerbatimArguments: prepared.windowsVerbatimArguments,
  });

  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function runVisible(
  cwd: string,
  args: readonly string[],
  command?: TurboCommand,
): Promise<number> {
  return new Promise((resolveStatus) => {
    const prepared = prepareTurboSpawn(
      command ?? resolveTurboCommand(cwd),
      args,
    );
    const child = spawn(prepared.file, [...prepared.args], {
      cwd,
      detached: process.platform !== "win32",
      shell: prepared.shell,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      stdio: "inherit",
    });
    let interruptedBy: NodeJS.Signals | undefined;
    const forward = (signal: NodeJS.Signals): void => {
      if (child.exitCode === null && child.signalCode === null) {
        interruptedBy = signal;
        const turboSignal = signal === "SIGTERM" ? "SIGINT" : signal;
        if (process.platform !== "win32" && child.pid !== undefined) {
          try {
            process.kill(-child.pid, turboSignal);
          } catch {
            child.kill(turboSignal);
          }
        } else {
          child.kill(turboSignal);
        }
      }
    };
    const forwardInterrupt = (): void => forward("SIGINT");
    const forwardTerminate = (): void => forward("SIGTERM");
    const removeSignalHandlers = (): void => {
      process.off("SIGINT", forwardInterrupt);
      process.off("SIGTERM", forwardTerminate);
    };

    process.on("SIGINT", forwardInterrupt);
    process.on("SIGTERM", forwardTerminate);
    child.once("error", (error) => {
      removeSignalHandlers();
      report(`Failed to start Turbo for ${args.join(" ")}: ${error.message}`);
      resolveStatus(1);
    });
    child.once("close", (code, signal) => {
      removeSignalHandlers();
      if (interruptedBy !== undefined) {
        resolveStatus(interruptedBy === "SIGINT" ? 130 : 143);
      } else if (code !== null) {
        resolveStatus(code);
      } else {
        resolveStatus(
          signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1,
        );
      }
    });
  });
}

function commandFailure(label: string, result: CommandResult): string {
  const details = result.stderr.trim();
  if (result.error !== undefined) {
    return `Failed to run Turbo ${label}: ${result.error.message}`;
  }
  return `Turbo ${label} failed (exit code ${String(result.status)})${details === "" ? "" : `:\n${details}`}`;
}

function roleTags(tags: readonly string[]): readonly string[] {
  return tags.filter(
    (tag) => tag.startsWith("quality:") || tag.startsWith("work:"),
  );
}

function publicGateTask(task: {
  readonly name: string;
  readonly packageName: string;
}): boolean {
  return (
    task.packageName === "//" && publicGateNames.has(task.name as TaskGate)
  );
}

function protectedVerificationTask(task: TurboTask): boolean {
  return (
    task.name === "check" ||
    task.name.startsWith("check:") ||
    task.name === "test" ||
    task.name.startsWith("test:") ||
    task.name === "verule" ||
    task.name === "lint" ||
    task.name === "typecheck" ||
    task.name === "format:check" ||
    task.name === "product:verify"
  );
}

function assignRole(
  task: Omit<TurboTask, "role">,
  diagnostics: string[],
): ScriptRole | undefined {
  const roles = roleTags(task.tags);
  const isPublicGate = publicGateTask(task);
  if (roles.length === 0) {
    diagnostics.push(
      `${task.fullName} is missing a single role tag; declare a quality scope or work purpose in the Turbo task tags`,
    );
    return undefined;
  }
  if (roles.length > 1) {
    diagnostics.push(
      `${task.fullName} has multiple role tags: ${roles.join(", ")}; each executable task must declare exactly one role`,
    );
    return undefined;
  }

  const role = roles[0]!;
  if (!validRoles.has(role as ScriptRole)) {
    diagnostics.push(`${task.fullName} uses unknown role tag ${role}`);
    return undefined;
  }
  const scriptRole = role as ScriptRole;
  const publicRole = task.name === "fix" ? "work:repair" : "quality:entry";
  if (isPublicGate && scriptRole !== publicRole) {
    diagnostics.push(
      `${task.fullName} is a public gate entry and must use role ${publicRole}, but uses ${scriptRole}`,
    );
    return undefined;
  }
  if (!isPublicGate && scriptRole === "quality:entry") {
    diagnostics.push(
      `${task.fullName} cannot use quality:entry; that role is reserved for the root check, check:heavy, and check:full gates`,
    );
    return undefined;
  }
  if (protectedVerificationTask(task) && !scriptRole.startsWith("quality:")) {
    diagnostics.push(
      `${task.fullName} is a reserved verification task and cannot use non-quality role ${scriptRole}`,
    );
    return undefined;
  }
  if (task.fullName === "//#product:verify" && scriptRole !== "quality:heavy") {
    diagnostics.push(
      `${task.fullName} is the root artifact verification task and must use role quality:heavy, but uses ${scriptRole}`,
    );
    return undefined;
  }

  return scriptRole;
}

export function readTaskDirectory(
  cwd: string,
  entryCommand = defaultEntryCommand,
  turboCommand?: TurboCommand,
): {
  readonly tasks: readonly TurboTask[];
  readonly diagnostics: readonly string[];
} {
  const result = runCaptured(cwd, ["query", turboTaskQuery], turboCommand);
  if (result.error !== undefined || result.status !== 0) {
    return {
      diagnostics: [commandFailure("native task directory query", result)],
      tasks: [],
    };
  }

  let response: unknown;
  try {
    response = JSON.parse(result.stdout) as unknown;
  } catch (error) {
    return {
      diagnostics: [
        `Turbo native task directory is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
      tasks: [],
    };
  }

  const packages =
    isRecord(response) && isRecord(response.data)
      ? response.data.packages
      : undefined;
  const packageItems = isRecord(packages) ? packages.items : undefined;
  if (!Array.isArray(packageItems)) {
    return {
      diagnostics: ["Turbo native task directory is missing packages.items"],
      tasks: [],
    };
  }

  const diagnostics: string[] = [];
  const tasks: TurboTask[] = [];
  for (const packageItem of packageItems) {
    if (!isRecord(packageItem) || !isNonEmptyString(packageItem.name)) {
      diagnostics.push(
        "Turbo native task directory contains an unrecognized workspace package",
      );
      continue;
    }
    const taskConnection = packageItem.tasks;
    const taskItems = isRecord(taskConnection)
      ? taskConnection.items
      : undefined;
    if (!Array.isArray(taskItems)) {
      diagnostics.push(
        `Turbo task directory for ${packageItem.name} is missing tasks.items`,
      );
      continue;
    }

    for (const taskItem of taskItems) {
      if (!isRecord(taskItem)) {
        diagnostics.push(
          `Turbo task directory for ${packageItem.name} contains an invalid task`,
        );
        continue;
      }
      const { name, fullName, tags, script, command } = taskItem;
      if (
        !isNonEmptyString(name) ||
        !isNonEmptyString(fullName) ||
        !Array.isArray(tags) ||
        !tags.every((tag) => typeof tag === "string")
      ) {
        diagnostics.push(
          `Turbo task entry for ${packageItem.name} is missing a name or tags`,
        );
        continue;
      }

      const executable = isNonEmptyString(script) || isNonEmptyString(command);
      const taskWithoutRole = {
        name,
        fullName,
        packageName: packageItem.name,
        tags,
        executable,
        ...(isNonEmptyString(script) ? { script } : {}),
      };
      if (publicGateTask(taskWithoutRole)) {
        const expectedCommand = `${entryCommand} ${name}`;
        if (script !== expectedCommand || command !== expectedCommand) {
          diagnostics.push(
            `${fullName} public gate is wired incorrectly; the package.json script and effective command must be ${expectedCommand}`,
          );
        }
      }
      if (!executable && roleTags(tags).length === 0) {
        tasks.push(taskWithoutRole);
        continue;
      }

      const role = assignRole(taskWithoutRole, diagnostics);
      tasks.push(
        role === undefined ? taskWithoutRole : { ...taskWithoutRole, role },
      );
    }
  }

  for (const name of publicGateNames) {
    if (
      !tasks.some((task) => task.packageName === "//" && task.name === name)
    ) {
      diagnostics.push(`Missing root public gate entry ${name}`);
    }
  }

  return { diagnostics, tasks };
}

function parseDryRun(
  cwd: string,
  tasks: readonly TurboTask[],
  turboCommand?: TurboCommand,
): {
  readonly taskIds: readonly string[];
  readonly diagnostics: readonly string[];
} {
  if (tasks.length === 0) {
    return { diagnostics: [], taskIds: [] };
  }
  const result = runCaptured(
    cwd,
    ["run", ...tasks.map((task) => task.fullName), "--dry=json"],
    turboCommand,
  );
  if (result.error !== undefined || result.status !== 0) {
    return {
      diagnostics: [commandFailure("task graph dry run", result)],
      taskIds: [],
    };
  }

  let response: unknown;
  try {
    response = JSON.parse(result.stdout) as unknown;
  } catch (error) {
    return {
      diagnostics: [
        `Turbo task graph dry run is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
      taskIds: [],
    };
  }
  if (!isRecord(response) || !Array.isArray(response.tasks)) {
    return {
      diagnostics: ["Turbo task graph dry run is missing tasks"],
      taskIds: [],
    };
  }

  const taskIds: string[] = [];
  const diagnostics: string[] = [];
  for (const task of response.tasks) {
    if (!isRecord(task) || !isNonEmptyString(task.taskId)) {
      diagnostics.push(
        "Turbo task graph dry run contains an unrecognized task ID",
      );
      continue;
    }
    taskIds.push(task.taskId);
  }

  return { diagnostics, taskIds };
}

function validateLayerClosure(
  layer: GateLayer,
  taskIds: readonly string[],
  tasksByName: ReadonlyMap<string, TurboTask>,
): readonly string[] {
  const diagnostics: string[] = [];
  for (const taskId of taskIds) {
    const dependency = tasksByName.get(taskId);
    if (dependency === undefined) {
      diagnostics.push(
        `${layer.label} task graph includes task ${taskId} that is absent from the task directory`,
      );
      continue;
    }
    if (publicGateTask(dependency)) {
      diagnostics.push(
        `${layer.label} task graph includes ${dependency.fullName}: leaf tasks must not depend on public aggregate gates`,
      );
    } else if (
      dependency.role !== undefined &&
      dependency.role !== layer.role &&
      dependency.role !== "work:preparation" &&
      !(layer.role !== "quality:light" && dependency.role === "quality:light")
    ) {
      const scope =
        layer.role === "quality:light" && dependency.role === "quality:heavy"
          ? "the light check must not indirectly start heavy verification"
          : `indirectly starting role ${dependency.role} is not allowed`;
      diagnostics.push(
        `${layer.label} task graph includes ${dependency.fullName}: ${scope}`,
      );
    }
  }

  return diagnostics;
}

function layerFor(role: GateLayer["role"]): GateLayer {
  return {
    role,
    label:
      role === "quality:light"
        ? "Light check"
        : role === "quality:heavy"
          ? "Heavy check"
          : "Fix",
  };
}

function layersFor(gate: TaskGate): readonly GateLayer[] {
  if (gate === "check") {
    return [layerFor("quality:light")];
  }
  if (gate === "check:heavy") {
    return [layerFor("quality:heavy")];
  }
  if (gate === "fix") {
    return [layerFor("work:repair")];
  }

  return [layerFor("quality:light"), layerFor("quality:heavy")];
}

export function inspectTaskGate(
  gate: TaskGate,
  cwd = process.cwd(),
  entryCommand = defaultEntryCommand,
  turboCommand?: TurboCommand,
): {
  readonly diagnostics: readonly string[];
  readonly plans: readonly {
    readonly layer: GateLayer;
    readonly tasks: readonly TurboTask[];
  }[];
} {
  if (!publicGateNames.has(gate)) {
    return {
      diagnostics: [`Unknown public gate: ${String(gate)}`],
      plans: [],
    };
  }

  const directory = readTaskDirectory(cwd, entryCommand, turboCommand);
  if (directory.diagnostics.length > 0) {
    return {
      diagnostics: directory.diagnostics,
      plans: [],
    };
  }
  const tasksByName = new Map(
    directory.tasks.map((task) => [task.fullName, task]),
  );
  const layers = layersFor(gate);
  const plans: {
    readonly layer: GateLayer;
    readonly tasks: readonly TurboTask[];
  }[] = [];
  const diagnostics: string[] = [];

  for (const task of directory.tasks) {
    if (task.executable || task.role === undefined) {
      continue;
    }
    const dryRun = parseDryRun(cwd, [task], turboCommand);
    diagnostics.push(...dryRun.diagnostics);
    if (
      dryRun.diagnostics.length === 0 &&
      !dryRun.taskIds.some(
        (taskId) => tasksByName.get(taskId)?.executable === true,
      )
    ) {
      diagnostics.push(
        `${task.fullName} declares dangling role tag ${task.role}: the native task graph of this command-less node reaches no executable work`,
      );
    }
  }

  for (const layer of layers) {
    const selected = directory.tasks.filter(
      (task) => task.role === layer.role && !publicGateTask(task),
    );
    const dryRun = parseDryRun(cwd, selected, turboCommand);
    diagnostics.push(...dryRun.diagnostics);
    diagnostics.push(
      ...validateLayerClosure(layer, dryRun.taskIds, tasksByName),
    );
    if (dryRun.diagnostics.length === 0) {
      if (
        !dryRun.taskIds.some(
          (taskId) => tasksByName.get(taskId)?.executable === true,
        )
      ) {
        diagnostics.push(
          `${layer.label} selected no valid executable tasks; declare ${layer.role} on the actual tasks`,
        );
      }
      if (layer.role === "quality:heavy") {
        const productVerify = tasksByName.get("//#product:verify");
        if (productVerify === undefined) {
          diagnostics.push(
            "Heavy check is missing required artifact verification task //#product:verify",
          );
        } else if (
          productVerify.role !== "quality:heavy" ||
          !dryRun.taskIds.includes("//#product:verify")
        ) {
          diagnostics.push(
            "Heavy check must include //#product:verify with role quality:heavy",
          );
        }
      }
    }
    plans.push({ layer, tasks: selected });
  }

  return { diagnostics, plans };
}

export async function runTaskGate(
  gate: TaskGate,
  cwd = process.cwd(),
  entryCommand = defaultEntryCommand,
  turboCommand?: TurboCommand,
): Promise<number> {
  const { diagnostics, plans } = inspectTaskGate(
    gate,
    cwd,
    entryCommand,
    turboCommand,
  );
  if (diagnostics.length > 0) {
    report(diagnostics.join("\n"));
    return 1;
  }

  for (const plan of plans) {
    if (plan.tasks.length === 0) {
      report(`${plan.layer.label} selected no tasks to execute`);
      return 1;
    }
    const status = await runVisible(
      cwd,
      [
        "run",
        ...plan.tasks.map((task) => task.fullName),
        "--continue=dependencies-successful",
        gate === "fix" ? "--output-logs=full" : "--output-logs=errors-only",
        "--log-order=grouped",
        "--log-prefix=task",
      ],
      turboCommand,
    );
    if (status !== 0) {
      return status;
    }
  }

  return 0;
}

export async function runTaskGateCli(
  entryCommand = defaultEntryCommand,
): Promise<void> {
  const [gate, ...extraArguments] = process.argv.slice(2);
  if (
    gate === undefined ||
    !publicGateNames.has(gate as TaskGate) ||
    extraArguments.length > 0
  ) {
    report(`Usage: ${entryCommand} <check|check:heavy|check:full|fix>`);
    process.exitCode = 2;
    return;
  }

  try {
    process.exitCode = await runTaskGate(
      gate as TaskGate,
      process.cwd(),
      entryCommand,
    );
  } catch (error) {
    report(
      `Public task gate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

function realpathOrResolve(filePath: string): string {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(realpathOrResolve(mainFile)).href === import.meta.url
) {
  void runTaskGateCli();
}
