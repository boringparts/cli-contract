import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { release as osRelease, tmpdir } from "node:os";
import path, { basename, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import {
  assertRegularTarball,
  packCandidateTarball,
} from "./pack-candidate.ts";
import {
  executePreparedCommand,
  isPathWithinDirectory,
  isRecord,
  parseJsonObject,
  readRuntimeMetadata,
  requiredRecord,
  requiredString,
  runPnpmCommand,
  type RuntimeMetadata,
} from "./runtime-metadata.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const corePackage = "@boringparts/cli-contract";
const expectedDescription = "Catch unhandled CLI outcomes at compile time.";

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => string;

export interface WritableOutput {
  write(chunk: string | Uint8Array): boolean;
}

export type VerifyScope = "all" | "package" | "runtime";

export interface VerifyPackedReleaseOptions {
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly repositoryRoot?: string;
  readonly tempRoot?: string;
  readonly runtimeMetadata?: RuntimeMetadata;
  readonly runCommand?: CommandRunner;
  readonly stdout?: WritableOutput;
  readonly stderr?: WritableOutput;
}

export interface PackedReleaseSummary {
  readonly scope: VerifyScope;
  readonly planOnly?: boolean;
  readonly package: {
    readonly name: string;
    readonly version: string;
    readonly tarball: string;
    readonly runtimes: readonly string[];
    readonly consumerTypesVerified: boolean;
  };
}

interface PackedRelease {
  readonly tarball: string;
  readonly version: string;
}

type ReleaseSource =
  | { readonly kind: "pack" }
  | { readonly kind: "pack-dir"; readonly packDirectory: string }
  | {
      readonly kind: "tarball";
      readonly tarball: string;
      readonly sha256?: string;
    };

interface VerificationRequest {
  readonly scope: VerifyScope;
  readonly source: ReleaseSource;
  readonly planOnly: boolean;
}

const usageMessage =
  "Usage: pnpm product:verify [-- [--pack-dir <Changesets pack-dir> [--plan-only] | --tarball <file.tgz> [--sha256 <sri-or-hex>]] [--scope <all|package|runtime>]]";

const verifyEnvKeys = {
  packDir: "CLI_CONTRACT_VERIFY_PACK_DIR",
  tarball: "CLI_CONTRACT_VERIFY_TARBALL",
  sha256: "CLI_CONTRACT_VERIFY_SHA256",
  scope: "CLI_CONTRACT_VERIFY_SCOPE",
} as const;

/**
 * Verifies a packed `@boringparts/cli-contract` release tarball against archive
 * invariants, the standalone TypeScript consumer matrix, and both supported
 * Node.js runtime baselines. Without `--pack-dir` or `--tarball`, packs the
 * workspace package once with `pnpm pack` into a temporary directory unless
 * `--scope runtime` requires an explicit candidate artifact. With `--plan-only`,
 * validates a Changesets `--pack-dir` publish plan, integrity digest, and
 * archive contents without running consumer matrices or runtime checks.
 */
export async function verifyPackedRelease(
  options: VerifyPackedReleaseOptions = {},
): Promise<PackedReleaseSummary> {
  const args = options.args ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const root = options.repositoryRoot ?? repositoryRoot;
  const cwd = options.cwd ?? process.cwd();
  const tempRoot = options.tempRoot ?? tmpdir();
  const executeCommand = options.runCommand ?? runCommand;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const { scope, source, planOnly } = parseVerificationRequest(args, env, cwd);
  const runPackageChecks =
    !planOnly && (scope === "all" || scope === "package");
  const runRuntimeChecks =
    !planOnly && (scope === "all" || scope === "runtime");
  const generatedPackDirectory =
    source.kind === "pack"
      ? await mkdtemp(resolve(tempRoot, "cli-contract-pack-"))
      : undefined;
  let resolvedTarball: string | undefined;

  try {
    const runtimeMetadata =
      options.runtimeMetadata ?? (await readRuntimeMetadata(root, corePackage));
    const expectedLicense =
      planOnly || runPackageChecks
        ? await readFile(resolve(root, "LICENSE"), "utf8")
        : undefined;

    const packed = await resolvePackedRelease(
      source,
      generatedPackDirectory,
      expectedLicense,
      runtimeMetadata.expectedEnginesNode,
      root,
      executeCommand,
      stdout,
      (tarball) => {
        resolvedTarball = tarball;
      },
    );

    if (runPackageChecks) {
      stderr.write("Verifying the standalone TypeScript 6/7 consumer matrix\n");
      const typecheckOutput = executeCommand(
        "pnpm",
        ["consumer:types", "--", "--tarball", packed.tarball],
        root,
      );
      if (typecheckOutput.length > 0) stdout.write(typecheckOutput);
    }

    const verifiedRuntimes: string[] = [];
    if (runRuntimeChecks) {
      for (const runtimeVersion of [
        runtimeMetadata.minimumRuntime,
        runtimeMetadata.workspaceRuntime,
      ]) {
        stderr.write(
          `Verifying real-process example consumption of the packed artifact on Node ${runtimeVersion}\n`,
        );
        const exampleOutput = executeCommand(
          "pnpm",
          [
            "--filter",
            "@cli-contract/example",
            "release:verify",
            "--",
            "--tarball",
            packed.tarball,
            "--node-version",
            runtimeVersion,
          ],
          root,
        );
        if (exampleOutput.length > 0) stdout.write(exampleOutput);
        verifiedRuntimes.push(runtimeVersion);
      }
    }

    const summary: PackedReleaseSummary = {
      scope,
      ...(planOnly ? { planOnly: true } : {}),
      package: {
        name: corePackage,
        version: packed.version,
        tarball: packed.tarball,
        runtimes: verifiedRuntimes,
        consumerTypesVerified: runPackageChecks,
      },
    };
    stdout.write(`${JSON.stringify(summary)}\n`);
    return summary;
  } catch (error) {
    stderr.write(
      `Artifact verification context: platform=${process.platform} (${osRelease()}), node=${process.versions.node}, source=${source.kind}, scope=${scope}, tarball=${resolvedTarball ?? "unresolved"}\n`,
    );
    throw error;
  } finally {
    if (generatedPackDirectory !== undefined) {
      await rm(generatedPackDirectory, { recursive: true, force: true });
    }
  }
}

function readFlagValue(values: readonly string[], index: number): string {
  const value = values[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(usageMessage);
  }
  return value;
}

function readOptionalEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (!Object.hasOwn(env, name)) return undefined;
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(`Environment variable ${name} cannot be empty`);
  }
  return trimmed;
}

function resolveCliOrEnvOption(
  cliValue: string | undefined,
  envValue: string | undefined,
  cliFlag: string,
  envName: string,
): string | undefined {
  if (cliValue !== undefined && envValue !== undefined) {
    throw new Error(
      `Conflicting verification inputs: both ${cliFlag} and ${envName} were provided`,
    );
  }
  return cliValue ?? envValue;
}

function parseVerifyScope(rawScope: string): VerifyScope {
  if (rawScope === "all" || rawScope === "package" || rawScope === "runtime") {
    return rawScope;
  }
  throw new Error(
    `Invalid verification scope "${rawScope}"; expected all, package, or runtime`,
  );
}

function parseVerificationRequest(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): VerificationRequest {
  const values = args[0] === "--" ? args.slice(1) : args;
  let cliPackDir: string | undefined;
  let cliTarball: string | undefined;
  let cliSha256: string | undefined;
  let cliScope: string | undefined;
  let cliPlanOnly = false;

  for (let index = 0; index < values.length; index++) {
    const flag = values[index];
    if (flag === "--pack-dir") {
      if (cliPackDir !== undefined) throw new Error(usageMessage);
      cliPackDir = readFlagValue(values, index++);
    } else if (flag === "--tarball") {
      if (cliTarball !== undefined) throw new Error(usageMessage);
      cliTarball = readFlagValue(values, index++);
    } else if (flag === "--sha256") {
      if (cliSha256 !== undefined) throw new Error(usageMessage);
      cliSha256 = readFlagValue(values, index++);
    } else if (flag === "--scope") {
      if (cliScope !== undefined) throw new Error(usageMessage);
      cliScope = readFlagValue(values, index++);
    } else if (flag === "--plan-only") {
      if (cliPlanOnly) throw new Error(usageMessage);
      cliPlanOnly = true;
    } else {
      throw new Error(usageMessage);
    }
  }

  const rawPackDir = resolveCliOrEnvOption(
    cliPackDir,
    readOptionalEnvValue(env, verifyEnvKeys.packDir),
    "--pack-dir",
    verifyEnvKeys.packDir,
  );
  const rawTarball = resolveCliOrEnvOption(
    cliTarball,
    readOptionalEnvValue(env, verifyEnvKeys.tarball),
    "--tarball",
    verifyEnvKeys.tarball,
  );
  const sha256 = resolveCliOrEnvOption(
    cliSha256,
    readOptionalEnvValue(env, verifyEnvKeys.sha256),
    "--sha256",
    verifyEnvKeys.sha256,
  );
  const rawScope = resolveCliOrEnvOption(
    cliScope,
    readOptionalEnvValue(env, verifyEnvKeys.scope),
    "--scope",
    verifyEnvKeys.scope,
  );
  if (
    cliPlanOnly &&
    (rawPackDir === undefined ||
      rawTarball !== undefined ||
      sha256 !== undefined ||
      rawScope !== undefined)
  ) {
    throw new Error(
      "--plan-only requires --pack-dir and cannot be combined with --tarball, --sha256, or --scope",
    );
  }

  const scope = cliPlanOnly ? "package" : parseVerifyScope(rawScope ?? "all");

  if (rawPackDir !== undefined && rawTarball !== undefined) {
    throw new Error(usageMessage);
  }
  if (sha256 !== undefined && rawTarball === undefined) {
    throw new Error(usageMessage);
  }
  if (scope === "runtime") {
    if (rawPackDir === undefined && rawTarball === undefined) {
      throw new Error(
        'Verification scope "runtime" requires an explicit candidate artifact (--tarball with --sha256, or --pack-dir)',
      );
    }
    if (rawTarball !== undefined && sha256 === undefined) {
      throw new Error(
        `Verification scope "runtime" requires --sha256 (or ${verifyEnvKeys.sha256}) when verifying --tarball`,
      );
    }
  }

  if (rawPackDir !== undefined) {
    return {
      scope,
      planOnly: cliPlanOnly,
      source: { kind: "pack-dir", packDirectory: resolve(cwd, rawPackDir) },
    };
  }
  if (rawTarball !== undefined) {
    if (sha256 !== undefined) validateSha256DigestFormat(sha256);
    return {
      scope,
      planOnly: false,
      source: {
        kind: "tarball",
        tarball: resolve(cwd, rawTarball),
        ...(sha256 === undefined ? {} : { sha256 }),
      },
    };
  }
  return { scope, planOnly: false, source: { kind: "pack" } };
}

async function resolvePackedRelease(
  source: ReleaseSource,
  generatedPackDirectory: string | undefined,
  expectedLicense: string | undefined,
  expectedEnginesNode: string,
  root: string,
  executeCommand: CommandRunner,
  stdout: WritableOutput,
  onTarballResolved: (tarball: string) => void,
): Promise<PackedRelease> {
  if (source.kind === "pack-dir") {
    return readPackedRelease(
      source.packDirectory,
      expectedLicense,
      expectedEnginesNode,
      onTarballResolved,
    );
  }
  if (source.kind === "tarball") {
    onTarballResolved(source.tarball);
    await assertRegularTarball(source.tarball, "Candidate");
    if (source.sha256 !== undefined) {
      await verifySha256Digest(
        source.tarball,
        source.sha256,
        "Candidate tarball SHA-256 mismatch",
      );
    }
    const version = await inspectTarball(
      source.tarball,
      corePackage,
      expectedLicense,
      expectedEnginesNode,
    );
    return { tarball: source.tarball, version };
  }
  if (generatedPackDirectory === undefined) {
    throw new Error("Missing temporary pack destination directory");
  }

  const packed = await packCandidateTarball({
    outDir: generatedPackDirectory,
    packageName: corePackage,
    repositoryRoot: root,
    runCommand: executeCommand,
    stdout,
    requireEmptyOutDir: false,
  });
  onTarballResolved(packed.tarballPath);
  const version = await inspectTarball(
    packed.tarballPath,
    corePackage,
    expectedLicense,
    expectedEnginesNode,
  );
  return { tarball: packed.tarballPath, version };
}

async function readPackedRelease(
  packDirectory: string,
  expectedLicense: string | undefined,
  expectedEnginesNode: string,
  onTarballResolved: (tarball: string) => void,
): Promise<PackedRelease> {
  const directoryStatus = await lstat(packDirectory);
  if (!directoryStatus.isDirectory() || directoryStatus.isSymbolicLink()) {
    throw new Error(
      `Changesets pack-dir is not a regular directory: ${packDirectory}`,
    );
  }

  const plan = parsePublishPlan(
    await readFile(resolve(packDirectory, "publish-plan.json"), "utf8"),
  );
  const releases = plan.flat().filter((item) => item.kind === "publish");
  if (releases.length === 0) {
    throw new Error(
      "The explicit pack-dir has no consumable Changesets publish plan",
    );
  }

  if (releases.length !== 1 || releases[0]?.name !== corePackage) {
    throw new Error(
      `The Changesets publish plan must contain exactly ${corePackage}`,
    );
  }

  const release = releases[0];
  if (release.tarball === undefined) {
    throw new Error(`Changesets did not record a tarball for ${release.name}`);
  }
  const tarball = resolve(packDirectory, release.tarball.path);
  if (!isPathWithinDirectory(packDirectory, tarball)) {
    throw new Error(
      `Changesets tarball path escapes the pack-dir: ${release.name}`,
    );
  }
  onTarballResolved(tarball);
  await assertRegularTarball(tarball, "Changesets");
  await verifySha256Digest(
    tarball,
    release.tarball.integrity,
    "Changesets tarball integrity does not match the publish plan",
    true,
  );
  const version = await inspectTarball(
    tarball,
    release.name,
    expectedLicense,
    expectedEnginesNode,
  );
  if (version !== release.version) {
    throw new Error(
      `Changesets plan version does not match the artifact version of ${release.name}`,
    );
  }

  const packageEntries = await readdir(resolve(packDirectory, "packages"));
  const expectedEntry = basename(tarball);
  if (packageEntries.length !== 1 || packageEntries[0] !== expectedEntry) {
    throw new Error(
      "The tgz files in the Changesets pack-dir do not match the publish plan",
    );
  }

  return { tarball, version };
}

interface PublishPlanRelease {
  readonly kind: string;
  readonly name: string;
  readonly version: string;
  readonly tarball?: Readonly<{ path: string; integrity: string }>;
}

function parsePublishPlan(
  text: string,
): readonly (readonly PublishPlanRelease[])[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Changesets publish-plan.json is not valid JSON");
  }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.plan)) {
    throw new Error("Changesets publish-plan.json has an invalid format");
  }
  return value.plan.map((group) => {
    if (!Array.isArray(group))
      throw new Error("Publish plan group has an invalid format");
    return group.map((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.kind !== "string" ||
        typeof entry.name !== "string" ||
        typeof entry.version !== "string"
      ) {
        throw new Error("Publish plan contains an invalid entry");
      }
      const rawTarball = entry.tarball;
      if (rawTarball === undefined) {
        return {
          kind: entry.kind,
          name: entry.name,
          version: entry.version,
        };
      }
      if (
        !isRecord(rawTarball) ||
        typeof rawTarball.path !== "string" ||
        typeof rawTarball.integrity !== "string"
      ) {
        throw new Error(
          `Invalid tarball info for ${entry.name} in the publish plan`,
        );
      }
      return {
        kind: entry.kind,
        name: entry.name,
        version: entry.version,
        tarball: {
          path: rawTarball.path,
          integrity: rawTarball.integrity,
        },
      };
    });
  });
}

function validateSha256DigestFormat(expected: string): "sri" | "hex" {
  if (/^sha256-[A-Za-z0-9+/]{43}=$/.test(expected)) {
    return "sri";
  }
  if (/^[0-9a-f]{64}$/i.test(expected)) {
    return "hex";
  }
  throw new Error(
    `Invalid --sha256 digest format; expected 64-character hex or sha256-<base64> SRI: ${expected}`,
  );
}

async function verifySha256Digest(
  tarball: string,
  expected: string,
  failurePrefix: string,
  requireSri = false,
): Promise<void> {
  const hash = createHash("sha256").update(await readFile(tarball));
  if (requireSri || expected.startsWith("sha256-")) {
    const actual = `sha256-${hash.digest("base64")}`;
    if (actual !== expected) {
      throw new Error(
        `${failurePrefix}: ${tarball} (expected ${expected}, got ${actual})`,
      );
    }
    return;
  }

  const normalizedExpected = expected.toLowerCase();
  const actual = hash.digest("hex");
  if (actual !== normalizedExpected) {
    throw new Error(
      `${failurePrefix}: ${tarball} (expected ${normalizedExpected}, got ${actual})`,
    );
  }
}

async function inspectTarball(
  tarball: string,
  expectedName: string,
  expectedLicense: string | undefined,
  expectedEnginesNode: string,
): Promise<string> {
  const archive = await readTarArchive(tarball);
  const entries = [...archive.keys()];
  verifyArchiveContents(entries, tarball);
  const manifest = parseManifest(
    readArchiveText(archive, "package.json", tarball),
  );
  verifyManifestMetadata(manifest, expectedName, expectedEnginesNode);
  verifyManifestTargets(manifest, entries);
  const version = requiredString(manifest, "version", "artifact package.json");
  if (expectedLicense !== undefined) {
    verifyPublicSourceLinks(archive, tarball, version, manifest, entries);
    const readme = readArchiveText(archive, "README.md", tarball);
    if (
      readme.trim().length === 0 ||
      !readme.includes("https://github.com/boringparts/cli-contract") ||
      !readme.includes(
        "https://github.com/boringparts/cli-contract/tree/main/packages/example",
      )
    ) {
      throw new Error(
        `Artifact README.md is missing repository or example links: ${tarball}`,
      );
    }
    const license = readArchiveText(archive, "LICENSE", tarball);
    if (license !== expectedLicense) {
      throw new Error(
        `Artifact LICENSE does not match the repository license: ${tarball}`,
      );
    }
    if (
      !license.includes("MIT License") ||
      !license.includes("Copyright (c) 2026 boringparts")
    ) {
      throw new Error(
        `Artifact LICENSE is missing MIT license content: ${tarball}`,
      );
    }
  }
  return version;
}

function verifyPublicSourceLinks(
  archive: ReadonlyMap<string, Buffer>,
  tarball: string,
  version: string,
  manifest: Readonly<Record<string, unknown>>,
  entries: readonly string[],
): void {
  const sourceTag = encodeURIComponent(`${corePackage}@${version}`);
  const expected = `https://github.com/boringparts/cli-contract/tree/${sourceTag}/packages/example`;
  const publicEntries = targetStrings(manifest.exports, "exports").filter(
    (target) => target.endsWith(".js") || target.endsWith(".d.ts"),
  );
  if (publicEntries.length === 0) {
    throw new Error(
      "Artifact has no public JS/type entries for source-link verification",
    );
  }
  for (const target of publicEntries) {
    const entry = target.slice(2);
    if (!entries.includes(entry)) {
      throw new Error(`Artifact is missing public entry ${target}`);
    }
    if (!readArchiveText(archive, entry, tarball).includes(expected)) {
      throw new Error(
        `Example link in artifact entry ${target} does not point to the matching source tag ${sourceTag}`,
      );
    }
  }
}

function readNullTerminatedUtf8(bytes: Buffer): string {
  const terminator = bytes.indexOf(0);
  const slice = terminator === -1 ? bytes : bytes.subarray(0, terminator);
  return slice.toString("utf8");
}

function verifyTarHeaderChecksum(header: Buffer, label: string): void {
  const rawChecksum = readNullTerminatedUtf8(header.subarray(148, 156)).trim();
  if (!/^[0-7]+$/.test(rawChecksum)) {
    throw new Error(`Invalid tar header checksum in ${label}`);
  }
  const expected = Number.parseInt(rawChecksum, 8);
  let actual = 0;
  for (let index = 0; index < 512; index++) {
    actual += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  }
  if (actual !== expected) {
    throw new Error(
      `Corrupt tar header checksum in ${label}: expected ${expected}, got ${actual}`,
    );
  }
}

function parsePaxHeaders(
  content: Buffer,
  label: string,
): {
  readonly path?: string;
  readonly size?: number;
} {
  let offset = 0;
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space === -1) {
      throw new Error(`Malformed PAX record in ${label}`);
    }
    const recordBytes = Number.parseInt(
      content.subarray(offset, space).toString("ascii"),
      10,
    );
    if (
      !Number.isFinite(recordBytes) ||
      recordBytes <= 0 ||
      offset + recordBytes > content.length
    ) {
      throw new Error(`Invalid PAX record length in ${label}`);
    }
    const record = content
      .subarray(space + 1, offset + recordBytes)
      .toString("utf8");
    if (!record.endsWith("\n")) {
      throw new Error(`Unterminated PAX record in ${label}`);
    }
    const body = record.slice(0, -1);
    const equals = body.indexOf("=");
    if (equals !== -1) {
      const key = body.slice(0, equals);
      const value = body.slice(equals + 1);
      if (key === "path") paxPath = value;
      if (key === "size") {
        const parsedSize = Number.parseInt(value, 10);
        if (!Number.isFinite(parsedSize) || parsedSize < 0) {
          throw new Error(`Invalid PAX size in ${label}: ${value}`);
        }
        paxSize = parsedSize;
      }
    }
    offset += recordBytes;
  }
  return {
    ...(paxPath === undefined ? {} : { path: paxPath }),
    ...(paxSize === undefined ? {} : { size: paxSize }),
  };
}

/**
 * Parses an uncompressed POSIX `ustar`/PAX tar buffer into relative `package/`
 * entries while preserving raw file bytes and line endings across all platforms.
 */
export function parseTarArchive(
  tarBytes: Buffer,
  label = "tar archive",
): ReadonlyMap<string, Buffer> {
  if (tarBytes.length === 0 || tarBytes.length % 512 !== 0) {
    throw new Error(`Invalid tar archive size in ${label}`);
  }
  const entries = new Map<string, Buffer>();
  let offset = 0;
  let nextPaxPath: string | undefined;
  let nextPaxSize: number | undefined;
  let nextGnuLongPath: string | undefined;

  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    verifyTarHeaderChecksum(header, label);

    const rawName = readNullTerminatedUtf8(header.subarray(0, 100));
    const rawPrefix = readNullTerminatedUtf8(header.subarray(345, 500));
    const rawSize = readNullTerminatedUtf8(header.subarray(124, 136)).trim();
    if (rawSize !== "" && !/^[0-7]+$/.test(rawSize)) {
      throw new Error(`Invalid tar entry size in ${label}: ${rawSize}`);
    }
    const headerSize = rawSize === "" ? 0 : Number.parseInt(rawSize, 8);
    if (!Number.isSafeInteger(headerSize) || headerSize < 0) {
      throw new Error(`Invalid tar entry size in ${label}: ${rawSize}`);
    }
    const size = nextPaxSize ?? headerSize;
    const typeByte = header[156] ?? 0;
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const contentStart = offset + 512;
    const contentEnd = contentStart + size;
    const blockEnd = contentStart + Math.ceil(size / 512) * 512;
    if (blockEnd > tarBytes.length) {
      throw new Error(`Truncated tar entry in ${label}: ${rawName}`);
    }
    const content = tarBytes.subarray(contentStart, contentEnd);
    offset = blockEnd;

    if (typeflag === "g") {
      nextPaxPath = undefined;
      nextPaxSize = undefined;
      nextGnuLongPath = undefined;
      continue;
    }
    if (typeflag === "x") {
      const pax = parsePaxHeaders(content, label);
      nextPaxPath = pax.path;
      nextPaxSize = pax.size;
      continue;
    }
    if (typeflag === "L") {
      nextGnuLongPath = readNullTerminatedUtf8(content);
      continue;
    }

    const rawPath = rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName;
    const entryPath = nextPaxPath ?? nextGnuLongPath ?? rawPath;
    nextPaxPath = undefined;
    nextPaxSize = undefined;
    nextGnuLongPath = undefined;

    if (typeflag !== "0") {
      throw new Error(
        `tgz contains unsupported non-file entry (${typeflag}): ${entryPath}`,
      );
    }
    if (entryPath.includes("\0") || entryPath.includes("\\")) {
      throw new Error(`tgz contains an invalid path: ${entryPath}`);
    }
    if (!entryPath.startsWith("package/")) {
      throw new Error(`tgz contains a path outside package/: ${entryPath}`);
    }
    const relativeEntry = entryPath.slice("package/".length);
    if (
      relativeEntry === "" ||
      relativeEntry.startsWith("/") ||
      path.posix.normalize(relativeEntry) !== relativeEntry ||
      !isPathWithinDirectory(
        "/package",
        `/package/${relativeEntry}`,
        path.posix,
      )
    ) {
      throw new Error(`tgz contains an invalid path: ${relativeEntry}`);
    }
    if (entries.has(relativeEntry)) {
      throw new Error(`tgz contains duplicate paths: ${label}`);
    }
    entries.set(relativeEntry, Buffer.from(content));
  }

  return entries;
}

/**
 * Reads and decompresses a `.tgz` package archive in pure Node.js without invoking external `tar`.
 */
export async function readTarArchive(
  tarball: string,
): Promise<ReadonlyMap<string, Buffer>> {
  const compressed = await readFile(tarball);
  const tarBytes = gunzipSync(compressed);
  return parseTarArchive(tarBytes, tarball);
}

function readArchiveText(
  archive: ReadonlyMap<string, Buffer>,
  entry: string,
  tarball: string,
): string {
  const bytes = archive.get(entry);
  if (bytes === undefined) {
    throw new Error(`Artifact is missing ${entry}: ${tarball}`);
  }
  return bytes.toString("utf8");
}

function verifyArchiveContents(
  entries: readonly string[],
  tarball: string,
): void {
  const required = new Set(["package.json", "LICENSE", "README.md"]);
  for (const entry of entries) {
    if (entry === "" || entry.includes("..") || entry.startsWith("/")) {
      throw new Error(`tgz contains an invalid path: ${entry}`);
    }
    if (required.has(entry)) {
      required.delete(entry);
      continue;
    }
    if (isDeniedArchivePath(entry)) {
      throw new Error(
        `tgz contains content from a non-public directory: ${entry}`,
      );
    }
    if (!isPublishedDistFile(entry)) {
      throw new Error(`tgz contains content outside dist/: ${entry}`);
    }
  }
  if (required.size > 0) {
    throw new Error(`tgz is missing ${[...required].join(", ")}`);
  }
  if (!entries.some((entry) => entry.startsWith("dist/"))) {
    throw new Error(`tgz contains no build output: ${tarball}`);
  }
}

function isDeniedArchivePath(entry: string): boolean {
  const lower = entry.toLowerCase();
  const segments = lower.split("/");
  return (
    lower.endsWith(".map") ||
    path.posix.basename(lower).startsWith("readme") ||
    segments.some((segment) =>
      [
        "src",
        "test",
        "cache",
        ".agents",
        "agent",
        "agents",
        "docs",
        "domain",
      ].includes(segment),
    )
  );
}

function isPublishedDistFile(entry: string): boolean {
  return /^dist\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|d\.ts)$/.test(
    entry,
  );
}

function parseManifest(text: string): Readonly<Record<string, unknown>> {
  const value = parseJsonObject(text, "Artifact package.json");
  const workspaceReference = findWorkspaceOrCatalog(value);
  if (workspaceReference !== undefined) {
    throw new Error(`Artifact package.json retains ${workspaceReference}`);
  }
  return value;
}

function findWorkspaceOrCatalog(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.includes("workspace:") || value.includes("catalog:")
      ? value
      : undefined;
  }
  if (Array.isArray(value)) {
    for (const member of value) {
      const found = findWorkspaceOrCatalog(member);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const member of Object.values(value)) {
      const found = findWorkspaceOrCatalog(member);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function verifyManifestMetadata(
  manifest: Readonly<Record<string, unknown>>,
  expectedName: string,
  expectedEnginesNode: string,
): void {
  if (
    requiredString(manifest, "name", "artifact package.json") !== expectedName
  ) {
    throw new Error(`Artifact package identity does not match ${expectedName}`);
  }
  if (
    !isStableVersion(
      requiredString(manifest, "version", "artifact package.json"),
    )
  ) {
    throw new Error("Artifact version is not a stable three-part version");
  }
  if (manifest.private === true)
    throw new Error("Artifact package is still marked private");
  if (manifest.sideEffects !== false)
    throw new Error("Artifact package must declare sideEffects: false");
  if (requiredString(manifest, "type", "artifact package.json") !== "module") {
    throw new Error("Artifact package is not ESM");
  }
  if (requiredString(manifest, "license", "artifact package.json") !== "MIT") {
    throw new Error("Artifact package.json license is not MIT");
  }
  if (
    requiredString(manifest, "homepage", "artifact package.json") !==
    "https://github.com/boringparts/cli-contract"
  ) {
    throw new Error("Artifact homepage metadata is incorrect");
  }
  if (
    requiredString(manifest, "description", "artifact package.json") !==
    expectedDescription
  ) {
    throw new Error("Artifact description metadata is incorrect");
  }
  const keywords = manifest.keywords;
  if (
    !Array.isArray(keywords) ||
    keywords.length === 0 ||
    !keywords.every((keyword) => typeof keyword === "string")
  ) {
    throw new Error("Artifact keywords are missing");
  }
  const engines = requiredRecord(manifest, "engines", "artifact package.json");
  if (engines.node !== expectedEnginesNode) {
    throw new Error(
      `Artifact package does not require Node ${expectedEnginesNode}: got ${String(engines.node)}`,
    );
  }
  const publishConfig = requiredRecord(
    manifest,
    "publishConfig",
    "artifact package.json",
  );
  if (publishConfig.access !== "public") {
    throw new Error(
      "Artifact package does not request public npm publish access",
    );
  }
  const repository = requiredRecord(
    manifest,
    "repository",
    "artifact package.json",
  );
  if (
    repository.url !== "git+https://github.com/boringparts/cli-contract.git"
  ) {
    throw new Error("Artifact repository metadata is incorrect");
  }
  const bugs = requiredRecord(manifest, "bugs", "artifact package.json");
  if (bugs.url !== "https://github.com/boringparts/cli-contract/issues") {
    throw new Error("Artifact bugs metadata is incorrect");
  }
}

function verifyManifestTargets(
  manifest: Readonly<Record<string, unknown>>,
  entries: readonly string[],
): void {
  if (manifest.imports !== undefined) {
    throw new Error("Artifact package.json must not declare private imports");
  }
  const exportsRecord = requiredRecord(
    manifest,
    "exports",
    "artifact package.json",
  );
  for (const requiredSubpath of [
    ".",
    "./node",
    "./testing",
    "./package.json",
  ]) {
    if (!Object.hasOwn(exportsRecord, requiredSubpath)) {
      throw new Error(
        `Artifact package.json exports is missing ${requiredSubpath}`,
      );
    }
  }
  const targets = [
    ...targetStrings(manifest.exports, "exports"),
    ...targetStrings(manifest.types, "types"),
  ];
  if (targets.length === 0) {
    throw new Error("Artifact package.json has no public entries");
  }
  for (const target of targets) {
    if (!target.startsWith("./") || target.includes("..")) {
      throw new Error(
        `Artifact entry is not a package-relative path: ${target}`,
      );
    }
    if (!entries.some((entry) => matchesTarget(target.slice(2), entry))) {
      throw new Error(`Artifact entry is not included in the tgz: ${target}`);
    }
  }
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const dependencies = manifest[field];
    if (dependencies === undefined) continue;
    if (!isRecord(dependencies)) {
      throw new Error(`Artifact package.json ${field} must be an object`);
    }
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof version !== "string" || !isRegistryVersionSpecifier(version)) {
        throw new Error(
          `Artifact dependency is not pinned to a registry version: ${name}`,
        );
      }
    }
  }
}

function targetStrings(value: unknown, field: string): readonly string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.flatMap((member) => targetStrings(member, field));
  }
  if (isRecord(value)) {
    return Object.values(value).flatMap((member) =>
      targetStrings(member, field),
    );
  }
  throw new Error(`Artifact package.json ${field} contains an invalid entry`);
}

function matchesTarget(pattern: string, entry: string): boolean {
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replaceAll("*", "[^/]*");
  return new RegExp(`^${escaped}$`).test(entry);
}

function isRegistryVersionSpecifier(value: string): boolean {
  return /^(?:\^|~)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
    value,
  );
}

function isStableVersion(value: string): boolean {
  return /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value);
}

function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  if (command === "pnpm") {
    return runPnpmCommand(args, cwd);
  }
  const output = executePreparedCommand([command], args, cwd);
  if (output.error !== undefined) throw output.error;
  if (output.status !== 0) {
    throw new Error(
      `${basename(command)} ${args.join(" ")} failed (${output.status ?? "unknown status"})\n${output.stderr}\n${output.stdout}`,
    );
  }
  return output.stdout;
}

if (import.meta.main) {
  void verifyPackedRelease().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Artifact verification failed: ${detail}\n`);
    process.exitCode = 1;
  });
}
