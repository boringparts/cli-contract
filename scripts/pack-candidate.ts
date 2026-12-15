import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { runPnpmCommand } from "./runtime-metadata.ts";

export const candidatePackageName = "@boringparts/cli-contract";
const repositoryRoot = resolve(import.meta.dirname, "..");
const usageMessage =
  "Usage: node --conditions=source scripts/pack-candidate.ts --out-dir <dir> [--github-output <file>]";

export type PackCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => string;

export interface PackWritableOutput {
  write(chunk: string | Uint8Array): boolean;
}

export interface PackCandidateOptions {
  readonly outDir: string;
  readonly packageName?: string;
  readonly repositoryRoot?: string;
  readonly runCommand?: PackCommandRunner;
  readonly stdout?: PackWritableOutput;
  readonly requireEmptyOutDir?: boolean;
}

export interface PackedCandidateResult {
  readonly packageName: string;
  readonly tarballName: string;
  readonly tarballPath: string;
  readonly sha256: string;
}

export interface RunPackCandidateOptions {
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly repositoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runCommand?: PackCommandRunner;
  readonly stdout?: PackWritableOutput;
}

/**
 * Verifies that `tarball` exists as a non-symlink regular `.tgz` archive.
 */
export async function assertRegularTarball(
  tarball: string,
  label: string,
): Promise<void> {
  const status = await lstat(tarball);
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    !tarball.endsWith(".tgz")
  ) {
    throw new Error(`${label} tarball is not a regular tgz file: ${tarball}`);
  }
}

/**
 * Computes the SRI `sha256-<base64>` digest for an existing file.
 */
export async function computeSha256Sri(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

/**
 * Packs the workspace package once via `pnpm pack` into `outDir` and returns
 * the generated tarball location alongside its `sha256-<base64>` SRI digest.
 */
export async function packCandidateTarball(
  options: PackCandidateOptions,
): Promise<PackedCandidateResult> {
  const root = options.repositoryRoot ?? repositoryRoot;
  const packageName = options.packageName ?? candidatePackageName;
  const executeCommand =
    options.runCommand ??
    ((command, args, cwd) => {
      if (command !== "pnpm") {
        throw new Error(`Unsupported command in pack-candidate: ${command}`);
      }
      return runPnpmCommand(args, cwd);
    });
  const requireEmptyOutDir = options.requireEmptyOutDir ?? true;

  await mkdir(options.outDir, { recursive: true });
  const existingEntries = await readdir(options.outDir);
  if (requireEmptyOutDir && existingEntries.length > 0) {
    throw new Error(
      `Pack destination directory is not empty: ${options.outDir}`,
    );
  }

  const output = executeCommand(
    "pnpm",
    ["--filter", packageName, "pack", "--pack-destination", options.outDir],
    root,
  );
  if (output.length > 0 && options.stdout !== undefined) {
    options.stdout.write(output);
  }

  const entries = await readdir(options.outDir);
  if (entries.length !== 1 || entries[0] === undefined) {
    throw new Error(
      `Expected pnpm pack to produce exactly one tarball in ${options.outDir}, found ${entries.length}`,
    );
  }
  const tarballName = entries[0];
  const tarballPath = resolve(options.outDir, tarballName);
  await assertRegularTarball(tarballPath, "Packed");
  const sha256 = await computeSha256Sri(tarballPath);

  return {
    packageName,
    tarballName,
    tarballPath,
    sha256,
  };
}

function parsePackCandidateArgs(
  args: readonly string[],
  cwd: string,
): {
  readonly outDir: string;
  readonly githubOutput?: string;
} {
  const values = args[0] === "--" ? args.slice(1) : args;
  let rawOutDir: string | undefined;
  let rawGithubOutput: string | undefined;

  for (let index = 0; index < values.length; index++) {
    const flag = values[index];
    if (flag === "--out-dir") {
      if (rawOutDir !== undefined) throw new Error(usageMessage);
      const value = values[index + 1];
      if (!value || value.startsWith("--")) throw new Error(usageMessage);
      rawOutDir = value;
      index++;
    } else if (flag === "--github-output") {
      if (rawGithubOutput !== undefined) throw new Error(usageMessage);
      const value = values[index + 1];
      if (!value || value.startsWith("--")) throw new Error(usageMessage);
      rawGithubOutput = value;
      index++;
    } else {
      throw new Error(usageMessage);
    }
  }

  if (rawOutDir === undefined) {
    throw new Error(usageMessage);
  }

  return {
    outDir: resolve(cwd, rawOutDir),
    ...(rawGithubOutput === undefined
      ? {}
      : { githubOutput: resolve(cwd, rawGithubOutput) }),
  };
}

function assertSingleLineOutputValue(name: string, value: string): string {
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw new Error(`Invalid control characters in GitHub output ${name}`);
  }
  return value;
}

/**
 * CLI entrypoint helper that packs the candidate package, optionally records
 * `tarball-name`, `tarball-path`, and `tarball-sha256` to `GITHUB_OUTPUT`, and
 * emits a JSON summary to stdout.
 */
export async function runPackCandidate(
  options: RunPackCandidateOptions = {},
): Promise<PackedCandidateResult> {
  const args = options.args ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const root = options.repositoryRoot ?? repositoryRoot;
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;

  const parsed = parsePackCandidateArgs(args, cwd);
  const result = await packCandidateTarball({
    outDir: parsed.outDir,
    repositoryRoot: root,
    ...(options.runCommand === undefined
      ? {}
      : { runCommand: options.runCommand }),
  });

  const githubOutputPath =
    parsed.githubOutput ??
    (env.GITHUB_OUTPUT !== undefined && env.GITHUB_OUTPUT.trim() !== ""
      ? resolve(cwd, env.GITHUB_OUTPUT)
      : undefined);

  if (githubOutputPath !== undefined) {
    const lines = [
      `tarball-name=${assertSingleLineOutputValue("tarball-name", result.tarballName)}`,
      `tarball-path=${assertSingleLineOutputValue("tarball-path", result.tarballPath)}`,
      `tarball-sha256=${assertSingleLineOutputValue("tarball-sha256", result.sha256)}`,
    ];
    await appendFile(githubOutputPath, `${lines.join("\n")}\n`, "utf8");
  }

  stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

if (import.meta.main) {
  void runPackCandidate().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Candidate pack failed: ${detail}\n`);
    process.exitCode = 1;
  });
}
