import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import { packCandidateTarball, runPackCandidate } from "./pack-candidate.ts";
import { runPnpmCommand } from "./runtime-metadata.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

async function createMinimalPackWorkspace(rootDir: string): Promise<string> {
  const workspaceDir = resolve(rootDir, "workspace");
  const libDir = resolve(workspaceDir, "packages/lib");
  await mkdir(resolve(libDir, "dist"), { recursive: true });
  await writeFile(
    resolve(workspaceDir, "pnpm-workspace.yaml"),
    "packages:\n  - 'packages/*'\n",
    "utf8",
  );
  await writeFile(
    resolve(workspaceDir, "package.json"),
    `${JSON.stringify({ name: "pack-fixture", private: true })}\n`,
    "utf8",
  );
  await writeFile(
    resolve(libDir, "package.json"),
    `${JSON.stringify({
      name: "@boringparts/cli-contract",
      version: "0.7.2",
      type: "module",
      files: ["dist"],
    })}\n`,
    "utf8",
  );
  await writeFile(
    resolve(libDir, "dist/index.js"),
    "export const ok = true;\n",
    "utf8",
  );
  return workspaceDir;
}

void test("packCandidateTarball packs once, computes SRI sha256, and writes GitHub outputs", async (t) => {
  const scratchRoot = await mkdtemp(resolve(tmpdir(), "pack-candidate-test-"));
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const workspaceDir = await createMinimalPackWorkspace(scratchRoot);
  const outDir = resolve(scratchRoot, "out");
  const githubOutputFile = resolve(scratchRoot, "github-output.txt");
  await writeFile(githubOutputFile, "", "utf8");

  let stdoutText = "";
  const result = await runPackCandidate({
    args: ["--out-dir", outDir],
    cwd: workspaceDir,
    repositoryRoot: workspaceDir,
    env: { GITHUB_OUTPUT: githubOutputFile },
    stdout: {
      write(chunk: string | Uint8Array): boolean {
        stdoutText +=
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    runCommand: (command, args, cwd) => {
      assert.equal(command, "pnpm");
      return runPnpmCommand(args, cwd);
    },
  });

  assert.equal(result.packageName, "@boringparts/cli-contract");
  assert.equal(result.tarballName, "boringparts-cli-contract-0.7.2.tgz");
  assert.equal(result.tarballPath, resolve(outDir, result.tarballName));
  assert.match(result.sha256, /^sha256-[A-Za-z0-9+/]{43}=$/);

  const bytes = await readFile(result.tarballPath);
  const expectedSri = `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
  assert.equal(result.sha256, expectedSri);
  assert.deepEqual(JSON.parse(stdoutText.trim()), result);

  const outputContent = await readFile(githubOutputFile, "utf8");
  assert.equal(
    outputContent,
    [
      `tarball-name=${result.tarballName}`,
      `tarball-path=${result.tarballPath}`,
      `tarball-sha256=${result.sha256}`,
      "",
    ].join("\n"),
  );
});

void test("packCandidateTarball rejects non-empty out-dir and invalid pack outputs", async (t) => {
  const scratchRoot = await mkdtemp(resolve(tmpdir(), "pack-candidate-err-"));
  t.after(async () => {
    await rm(scratchRoot, { recursive: true, force: true });
  });

  const nonEmptyOutDir = resolve(scratchRoot, "non-empty");
  await mkdir(nonEmptyOutDir, { recursive: true });
  await writeFile(resolve(nonEmptyOutDir, "stale.tgz"), "stale", "utf8");

  await assert.rejects(
    () =>
      packCandidateTarball({
        outDir: nonEmptyOutDir,
        repositoryRoot: scratchRoot,
        runCommand: () => "",
      }),
    /not empty/i,
  );

  const emptyOutDir = resolve(scratchRoot, "empty");
  await assert.rejects(
    () =>
      packCandidateTarball({
        outDir: emptyOutDir,
        repositoryRoot: scratchRoot,
        runCommand: () => "",
      }),
    /exactly one tarball/i,
  );

  const cliError = spawnSync(
    process.execPath,
    ["--conditions=source", "scripts/pack-candidate.ts"],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  );
  assert.equal(cliError.status, 1);
  assert.match(cliError.stderr, /Usage:/i);
});
