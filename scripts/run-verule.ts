import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { resolvePackageBinCommand } from "./runtime-metadata.ts";

export interface RunVeruleSpawnResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error | undefined;
}

export type RunVeruleSpawn = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly stdio: "inherit";
    readonly shell: false;
  },
) => RunVeruleSpawnResult;

export interface RunVeruleOptions {
  readonly cwd?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly execPath?: string | undefined;
  readonly spawn?: RunVeruleSpawn | undefined;
  readonly report?: ((message: string) => void) | undefined;
}

/**
 * Returns whether the current host matches `linux-x64`.
 * Upstream `tssae@0.2.3` only bundles a single Linux x86-64 ELF binary without
 * macOS or Windows prebuilds, so `verule check` can only execute on `linux-x64`.
 */
export function isVeruleSupportedHost(
  platform: NodeJS.Platform,
  arch: string,
): boolean {
  return platform === "linux" && arch === "x64";
}

/**
 * Runs `@boringparts/verule`'s `verule check` on `linux-x64` hosts and skips
 * with an explicit diagnostic notice on unsupported hosts where `tssae@0.2.3`
 * lacks a native prebuild.
 */
export function runVerule(options?: RunVeruleOptions): number {
  const cwd = options?.cwd ?? resolve(import.meta.dirname, "..");
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const args = options?.args ?? [];
  const execPath = options?.execPath ?? process.execPath;
  const spawn = options?.spawn ?? spawnSync;
  const report =
    options?.report ??
    ((message: string) => {
      process.stderr.write(message);
    });

  if (!isVeruleSupportedHost(platform, arch)) {
    report(
      `Skipping verule check on ${platform}/${arch}: upstream tssae@0.2.3 only bundles a linux-x64 native binary; verule check remains strictly enforced on linux-x64.\n`,
    );
    return 0;
  }

  const [nodeExec, veruleCli] = resolvePackageBinCommand(
    cwd,
    ["@boringparts/verule"],
    "verule",
    execPath,
  );
  const result = spawn(nodeExec, [veruleCli, "check", ...args], {
    cwd,
    stdio: "inherit",
    shell: false,
  });

  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    report(`verule check terminated by signal ${result.signal}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  try {
    process.exitCode = runVerule({ args });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`verule check failed: ${detail}\n`);
    process.exitCode = 1;
  }
}
