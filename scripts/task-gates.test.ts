import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  inspectTaskGate,
  prepareTurboSpawn,
  resolveTurboCommand,
  runTaskGate,
} from "./task-gates.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const entryCommand = "node --conditions=source scripts/task-gates.ts";
const repoTurboCommand = resolveTurboCommand(repositoryRoot);

function envWithSinglePath(pathValue: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  let pathKey = process.platform === "win32" ? "Path" : "PATH";
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === "PATH") {
      pathKey = key;
      continue;
    }
    next[key] = value;
  }
  next[pathKey] = pathValue;
  return next;
}

type SyntheticSubPackage = {
  readonly directory: string;
  readonly name: string;
  readonly scripts: Record<string, string>;
  readonly tasks: Record<string, unknown>;
  readonly dependencies?: Record<string, string>;
};

function createSyntheticWorkspace(
  t: test.TestContext,
  options: {
    readonly prefix?: string;
    readonly scripts: Record<string, string>;
    readonly tasks: Record<string, unknown>;
    readonly packages?: readonly SyntheticSubPackage[];
  },
): string {
  const dir = mkdtempSync(join(tmpdir(), options.prefix ?? "task-gates-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "synthetic-root",
        private: true,
        packageManager: "pnpm@12.25.1",
        scripts: options.scripts,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "turbo.json"),
    JSON.stringify({ tasks: options.tasks }, null, 2),
  );
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    "packages:\n  - packages/*\n",
  );

  for (const subPackage of options.packages ?? []) {
    const subDir = join(dir, subPackage.directory);
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, "package.json"),
      JSON.stringify(
        {
          name: subPackage.name,
          private: true,
          ...(subPackage.dependencies === undefined
            ? {}
            : { dependencies: subPackage.dependencies }),
          scripts: subPackage.scripts,
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(subDir, "turbo.json"),
      JSON.stringify({ extends: ["//"], tasks: subPackage.tasks }, null, 2),
    );
  }

  return dir;
}

function basePublicScripts(): Record<string, string> {
  return {
    check: `${entryCommand} check`,
    "check:heavy": `${entryCommand} check:heavy`,
    "check:full": `${entryCommand} check:full`,
    fix: `${entryCommand} fix`,
  };
}

function basePublicTasks(): Record<string, unknown> {
  return {
    "//#check": { tags: ["quality:entry"] },
    "//#check:heavy": { tags: ["quality:entry"] },
    "//#check:full": { tags: ["quality:entry"] },
    "//#fix": { tags: ["work:repair"] },
  };
}

void test("repository light gate includes //#test, //#verule, and excludes check:workspace", () => {
  const inspection = inspectTaskGate("check", repositoryRoot, entryCommand);
  assert.deepEqual(inspection.diagnostics, []);
  assert.equal("conditionalTasks" in inspection, false);

  const selectedNames = inspection.plans.flatMap((plan) =>
    plan.tasks.map((task) => task.fullName),
  );
  assert.equal(selectedNames.includes("//#verule"), true);
  assert.equal(selectedNames.includes("//#test"), true);
  assert.equal(selectedNames.includes("@boringparts/cli-contract#test"), true);
  assert.equal(selectedNames.includes("@cli-contract/example#test"), true);
  assert.equal(selectedNames.includes("//#check:workspace"), false);
});

void test("rejects quality:conditional as an unknown role tag", (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      legacy: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#legacy": { outputs: [], tags: ["quality:conditional"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  const inspection = inspectTaskGate("check", dir, entryCommand, [
    process.execPath,
    resolve(repositoryRoot, "node_modules/turbo/bin/turbo"),
  ]);
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("//#legacy uses unknown role tag quality:conditional"),
    ),
    true,
  );
});

void test("runTaskGate does not emit conditional skipped warning", async (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  let stderr = "";
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  };

  try {
    const status = await runTaskGate("check", dir, entryCommand, [
      process.execPath,
      resolve(repositoryRoot, "node_modules/turbo/bin/turbo"),
    ]);
    assert.equal(status, 0);
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(stderr.includes("Conditional verification not run"), false);
});

void test("fails when heavy gate selects no tasks instead of skipping with zero", async (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  const heavyInspection = inspectTaskGate(
    "check:heavy",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.notEqual(heavyInspection.diagnostics.length, 0);

  const fullInspection = inspectTaskGate(
    "check:full",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.notEqual(fullInspection.diagnostics.length, 0);

  const heavyStatus = await runTaskGate(
    "check:heavy",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(heavyStatus, 1);

  const fullStatus = await runTaskGate(
    "check:full",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(fullStatus, 1);
});

void test("fails when //#product:verify is missing even if other heavy tasks exist", async (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
    packages: [
      {
        directory: "packages/example",
        name: "@cli-contract/example",
        scripts: { "test:e2e": 'node -e "process.exit(0)"' },
        tasks: {
          "test:e2e": { cache: false, tags: ["quality:heavy"] },
        },
      },
    ],
  });

  const heavyInspection = inspectTaskGate(
    "check:heavy",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    heavyInspection.diagnostics.some((line) =>
      line.includes("//#product:verify"),
    ),
    true,
  );

  const fullStatus = await runTaskGate(
    "check:full",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(fullStatus, 1);
});

void test("fails when //#product:verify is downgraded to quality:light or work:on-demand", (t) => {
  const lightDir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:light"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  const lightDowngrade = inspectTaskGate(
    "check:full",
    lightDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    lightDowngrade.diagnostics.some((line) =>
      line.includes("//#product:verify"),
    ),
    true,
  );

  const onDemandDir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["work:on-demand"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  const onDemandDowngrade = inspectTaskGate(
    "check",
    onDemandDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    onDemandDowngrade.diagnostics.some((line) =>
      line.includes("//#product:verify"),
    ),
    true,
  );
});

void test("fails when fix gate selects no repair tasks instead of skipping with zero", async (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
    },
  });

  const inspection = inspectTaskGate(
    "fix",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.notEqual(inspection.diagnostics.length, 0);
  const status = await runTaskGate("fix", dir, entryCommand, repoTurboCommand);
  assert.equal(status, 1);
});

void test("repository heavy, full, and fix gates satisfy layer ordering and dependencies", () => {
  const heavy = inspectTaskGate("check:heavy", repositoryRoot, entryCommand);
  assert.deepEqual(heavy.diagnostics, []);
  const heavyTasks = heavy.plans.flatMap((plan) =>
    plan.tasks.map((task) => task.fullName),
  );
  assert.equal(heavyTasks.includes("//#product:verify"), true);
  assert.equal(heavyTasks.includes("@cli-contract/example#test:e2e"), true);

  const full = inspectTaskGate("check:full", repositoryRoot, entryCommand);
  assert.deepEqual(full.diagnostics, []);
  assert.deepEqual(
    full.plans.map((plan) => plan.layer.role),
    ["quality:light", "quality:heavy"],
  );

  const fix = inspectTaskGate("fix", repositoryRoot, entryCommand);
  assert.deepEqual(fix.diagnostics, []);
  const fixTasks = fix.plans.flatMap((plan) =>
    plan.tasks.map((task) => task.fullName),
  );
  assert.equal(fixTasks.includes("//#format:write"), true);
  assert.equal(fixTasks.includes("//#lint:fix"), true);
});

void test("rejects miswired, missing, or mis-roled public gate entries", (t) => {
  const miswiredDir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      check: "turbo run lint",
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });
  const miswired = inspectTaskGate(
    "check",
    miswiredDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    miswired.diagnostics.some((line) =>
      line.includes("//#check public gate is wired incorrectly"),
    ),
    true,
  );

  const { "check:heavy": _omitted, ...incompleteScripts } = basePublicScripts();
  const missingEntryDir = createSyntheticWorkspace(t, {
    scripts: {
      ...incompleteScripts,
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      "//#check": { tags: ["quality:entry"] },
      "//#check:full": { tags: ["quality:entry"] },
      "//#fix": { tags: ["work:repair"] },
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });
  const missingEntry = inspectTaskGate(
    "check",
    missingEntryDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    missingEntry.diagnostics.some((line) =>
      line.includes("Missing root public gate entry check:heavy"),
    ),
    true,
  );

  const wrongRoleDir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      "//#check": { tags: ["work:repair"] },
      "//#check:heavy": { tags: ["quality:entry"] },
      "//#check:full": { tags: ["quality:entry"] },
      "//#fix": { tags: ["quality:entry"] },
      "//#lint": { outputs: [], tags: ["quality:entry"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });
  const wrongRole = inspectTaskGate(
    "check",
    wrongRoleDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    wrongRole.diagnostics.some((line) =>
      line.includes(
        "//#check is a public gate entry and must use role quality:entry",
      ),
    ),
    true,
  );
  assert.equal(
    wrongRole.diagnostics.some((line) =>
      line.includes(
        "//#fix is a public gate entry and must use role work:repair",
      ),
    ),
    true,
  );
  assert.equal(
    wrongRole.diagnostics.some((line) =>
      line.includes("//#lint cannot use quality:entry"),
    ),
    true,
  );
});

void test("rejects missing, conflicting, unknown, and protected-verification roles", (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      untagged: 'node -e "process.exit(0)"',
      conflicting: 'node -e "process.exit(0)"',
      unknownRole: 'node -e "process.exit(0)"',
      verule: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#untagged": { outputs: [], tags: [] },
      "//#conflicting": {
        outputs: [],
        tags: ["quality:light", "quality:heavy"],
      },
      "//#unknownRole": { outputs: [], tags: ["quality:mystery"] },
      "//#verule": { outputs: [], tags: ["work:on-demand"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });

  const inspection = inspectTaskGate(
    "check",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("//#untagged is missing a single role tag"),
    ),
    true,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("//#conflicting has multiple role tags"),
    ),
    true,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("//#unknownRole uses unknown role tag quality:mystery"),
    ),
    true,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("//#verule is a reserved verification task"),
    ),
    true,
  );
});

void test("rejects command-less aggregate tasks with no executable dependencies and light tasks reaching heavy tasks", (t) => {
  const dir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify": 'node -e "process.exit(0)"',
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#emptyAggregate": {
        dependsOn: ["@cli-contract/tooling#build"],
        tags: ["quality:light"],
      },
      "//#lint": {
        dependsOn: ["//#product:verify"],
        outputs: [],
        tags: ["quality:light"],
      },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
    packages: [
      {
        directory: "packages/tooling",
        name: "@cli-contract/tooling",
        scripts: {},
        tasks: {
          build: { dependsOn: [], inputs: [], outputs: [], tags: [] },
        },
      },
    ],
  });

  const inspection = inspectTaskGate(
    "check",
    dir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes(
        "//#emptyAggregate declares dangling role tag quality:light",
      ),
    ),
    true,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes(
        "the light check must not indirectly start heavy verification",
      ),
    ),
    true,
  );
});

void test("check:heavy builds prerequisite artifacts and check:full runs light before heavy and propagates exit status", async (t) => {
  const buildDir = createSyntheticWorkspace(t, {
    prefix: "task gates build ",
    scripts: {
      ...basePublicScripts(),
      lint: 'node -e "process.exit(0)"',
      "product:verify":
        "node -e \"const fs=require('node:fs');if(!fs.existsSync('packages/core/dist/built.txt'))process.exit(4);\"",
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { outputs: [], tags: ["quality:light"] },
      "//#product:verify": {
        dependsOn: ["@synthetic/core#build"],
        cache: false,
        tags: ["quality:heavy"],
      },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
    packages: [
      {
        directory: "packages/core",
        name: "@synthetic/core",
        scripts: {
          build:
            "node -e \"const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/built.txt','ok');\"",
        },
        tasks: {
          build: {
            outputs: ["dist/**"],
            cache: false,
            tags: ["work:preparation"],
          },
        },
      },
    ],
  });

  const heavyStatus = await runTaskGate(
    "check:heavy",
    buildDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.equal(heavyStatus, 0);
  assert.equal(
    existsSync(join(buildDir, "packages/core/dist/built.txt")),
    true,
  );

  const traceFile = join(buildDir, "execution-trace.log");
  const orderDir = createSyntheticWorkspace(t, {
    prefix: "task gates order ",
    scripts: {
      ...basePublicScripts(),
      lint: "node trace-light.mjs",
      "product:verify": "node trace-heavy.mjs",
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { cache: false, outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });
  writeFileSync(
    join(orderDir, "trace-light.mjs"),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(traceFile)}, "light\\n");\n`,
  );
  writeFileSync(
    join(orderDir, "trace-heavy.mjs"),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(traceFile)}, "heavy\\n");\n`,
  );

  assert.equal(
    await runTaskGate("check:full", orderDir, entryCommand, repoTurboCommand),
    0,
  );
  assert.equal(readFileSync(traceFile, "utf8"), "light\nheavy\n");

  const shortCircuitTrace = join(buildDir, "short-circuit.log");
  const failingLightDir = createSyntheticWorkspace(t, {
    scripts: {
      ...basePublicScripts(),
      lint: "node trace-light-fail.mjs",
      "product:verify": "node trace-heavy.mjs",
      "format:write": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#lint": { cache: false, outputs: [], tags: ["quality:light"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
      "//#format:write": { cache: false, tags: ["work:repair"] },
    },
  });
  writeFileSync(
    join(failingLightDir, "trace-light-fail.mjs"),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(shortCircuitTrace)}, "light\\n");\nprocess.exit(3);\n`,
  );
  writeFileSync(
    join(failingLightDir, "trace-heavy.mjs"),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(shortCircuitTrace)}, "heavy\\n");\n`,
  );

  const failedStatus = await runTaskGate(
    "check:full",
    failingLightDir,
    entryCommand,
    repoTurboCommand,
  );
  assert.notEqual(failedStatus, 0);
  assert.equal(readFileSync(shortCircuitTrace, "utf8"), "light\n");

  const stubTurbo = join(buildDir, "stub-turbo.mjs");
  writeFileSync(
    stubTurbo,
    `
    const args = process.argv.slice(2);
    if (args[0] === "query") {
      process.stdout.write(JSON.stringify({
        data: {
          packages: {
            items: [{
              name: "//",
              tasks: {
                items: [
                  { name: "check", fullName: "//#check", tags: ["quality:entry"], script: ${JSON.stringify(`${entryCommand} check`)}, command: ${JSON.stringify(`${entryCommand} check`)} },
                  { name: "check:heavy", fullName: "//#check:heavy", tags: ["quality:entry"], script: ${JSON.stringify(`${entryCommand} check:heavy`)}, command: ${JSON.stringify(`${entryCommand} check:heavy`)} },
                  { name: "check:full", fullName: "//#check:full", tags: ["quality:entry"], script: ${JSON.stringify(`${entryCommand} check:full`)}, command: ${JSON.stringify(`${entryCommand} check:full`)} },
                  { name: "fix", fullName: "//#fix", tags: ["work:repair"], script: ${JSON.stringify(`${entryCommand} fix`)}, command: ${JSON.stringify(`${entryCommand} fix`)} },
                  { name: "lint", fullName: "//#lint", tags: ["quality:light"], script: "x", command: "x" },
                  { name: "product:verify", fullName: "//#product:verify", tags: ["quality:heavy"], script: "x", command: "x" },
                  { name: "format:write", fullName: "//#format:write", tags: ["work:repair"], script: "x", command: "x" }
                ]
              }
            }]
          }
        }
      }));
      process.exit(0);
    }
    if (args.includes("--dry=json")) {
      const selected = args.filter((a) => a.startsWith("//#"));
      process.stdout.write(JSON.stringify({ tasks: selected.map((taskId) => ({ taskId })) }));
      process.exit(0);
    }
    process.exit(7);
    `,
  );
  const exactExitStatus = await runTaskGate("check", buildDir, entryCommand, [
    process.execPath,
    stubTurbo,
  ]);
  assert.equal(exactExitStatus, 7);

  const invalidCli = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      resolve(repositoryRoot, "scripts/task-gates.ts"),
      "bogus",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.equal(invalidCli.status, 2);
});

void test("resolveTurboCommand resolves local turbo JS entry and platform PATH executables including paths with spaces", (t) => {
  const spacedDir = mkdtempSync(join(tmpdir(), "turbo resolve spaces "));
  t.after(() => {
    rmSync(spacedDir, { recursive: true, force: true });
  });

  const localTurboDir = join(spacedDir, "node_modules", "turbo", "bin");
  mkdirSync(localTurboDir, { recursive: true });
  writeFileSync(
    join(spacedDir, "package.json"),
    JSON.stringify({ name: "spaced-ws", private: true }),
  );
  writeFileSync(
    join(spacedDir, "node_modules", "turbo", "package.json"),
    JSON.stringify({ name: "turbo", version: "2.11.13" }),
  );
  const localTurboBin = join(localTurboDir, "turbo");
  writeFileSync(localTurboBin, "// fake turbo entry\n");

  for (const platform of ["linux", "darwin", "win32"] as const) {
    assert.deepEqual(
      resolveTurboCommand(spacedDir, {
        platform,
        env: {},
        execPath: "/custom node/bin/node",
      }),
      ["/custom node/bin/node", localTurboBin],
    );
  }

  const winNoLocal = mkdtempSync(join(tmpdir(), "win no local "));
  const winBinDir = mkdtempSync(join(tmpdir(), "win path spaces "));
  t.after(() => {
    rmSync(winNoLocal, { recursive: true, force: true });
    rmSync(winBinDir, { recursive: true, force: true });
  });
  writeFileSync(
    join(winNoLocal, "package.json"),
    JSON.stringify({ name: "no-local", private: true }),
  );
  writeFileSync(join(winBinDir, "turbo"), "#!/bin/sh\n");
  const winTurboCmd = join(winBinDir, "turbo.cmd");
  writeFileSync(winTurboCmd, "@echo off\r\n");

  assert.deepEqual(
    resolveTurboCommand(winNoLocal, {
      platform: "win32",
      env: { Path: `"${winBinDir}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    }),
    [winTurboCmd],
  );

  const winTurboExe = join(winBinDir, "turbo.exe");
  writeFileSync(winTurboExe, "");
  assert.deepEqual(
    resolveTurboCommand(winNoLocal, {
      platform: "win32",
      env: { Path: winBinDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    }),
    [winTurboExe],
  );

  const pnpmScript = join(winBinDir, "pnpm.cjs");
  writeFileSync(pnpmScript, "// pnpm cjs\n");
  assert.deepEqual(
    resolveTurboCommand(winNoLocal, {
      platform: "win32",
      env: { npm_execpath: pnpmScript, Path: "" },
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    }),
    ["C:\\Program Files\\nodejs\\node.exe", pnpmScript, "exec", "turbo"],
  );

  const posixBinDir = mkdtempSync(join(tmpdir(), "posix path spaces "));
  t.after(() => {
    rmSync(posixBinDir, { recursive: true, force: true });
  });
  const posixTurbo = join(posixBinDir, "turbo");
  writeFileSync(posixTurbo, "#!/bin/sh\nexit 0\n");
  chmodSync(posixTurbo, 0o755);
  assert.deepEqual(
    resolveTurboCommand(winNoLocal, {
      platform: "linux",
      env: { PATH: posixBinDir },
    }),
    [posixTurbo],
  );
});

void test("prepareTurboSpawn keeps shell false for node/exe and wraps Windows .cmd safely", () => {
  const nodeLaunch = prepareTurboSpawn(
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\repo with spaces\\turbo"],
    ["query", "{ packages { items { name } } }"],
    { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
  );
  assert.deepEqual(nodeLaunch, {
    file: "C:\\Program Files\\nodejs\\node.exe",
    args: [
      "C:\\repo with spaces\\turbo",
      "query",
      "{ packages { items { name } } }",
    ],
    shell: false,
    windowsVerbatimArguments: false,
  });

  const cmdLaunch = prepareTurboSpawn(
    ["C:\\Program Files\\pnpm\\pnpm.cmd", "exec", "turbo"],
    ["query", "{ packages { items { name } } }"],
    { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
  );
  assert.equal(cmdLaunch.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmdLaunch.shell, false);
  assert.equal(cmdLaunch.windowsVerbatimArguments, true);
  assert.deepEqual(cmdLaunch.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    cmdLaunch.args[3],
    '""C:\\Program Files\\pnpm\\pnpm.cmd" "exec" "turbo" "query" "{ packages { items { name } } }""',
  );
});

void test("executes check and fix end-to-end in an isolated spaced workspace without overriding turboCommand", async (t) => {
  const dir = createSyntheticWorkspace(t, {
    prefix: "task gates spaced fix ",
    scripts: {
      ...basePublicScripts(),
      "format:check": "node check-format.mjs",
      "format:write": "node fix-format.mjs",
      "product:verify": 'node -e "process.exit(0)"',
    },
    tasks: {
      ...basePublicTasks(),
      "//#format:check": { cache: false, outputs: [], tags: ["quality:light"] },
      "//#format:write": { cache: false, outputs: [], tags: ["work:repair"] },
      "//#product:verify": { cache: false, tags: ["quality:heavy"] },
    },
  });

  const targetFile = join(dir, "sample.txt");
  writeFileSync(targetFile, "dirty   value\n");
  writeFileSync(
    join(dir, "check-format.mjs"),
    `import { readFileSync } from "node:fs";
if (readFileSync("sample.txt", "utf8") !== "clean value\\n") {
  process.exit(1);
}
`,
  );
  writeFileSync(
    join(dir, "fix-format.mjs"),
    `import { writeFileSync } from "node:fs";
writeFileSync("sample.txt", "clean value\\n");
`,
  );

  const localTurboDir = join(dir, "node_modules", "turbo", "bin");
  mkdirSync(localTurboDir, { recursive: true });
  writeFileSync(
    join(dir, "node_modules", "turbo", "package.json"),
    JSON.stringify({ name: "turbo", version: "2.11.13" }),
  );
  writeFileSync(
    join(localTurboDir, "turbo"),
    `require(${JSON.stringify(resolve(repositoryRoot, "node_modules/turbo/bin/turbo"))});\n`,
  );

  assert.equal(await runTaskGate("check", dir, entryCommand), 1);
  assert.equal(await runTaskGate("fix", dir, entryCommand), 0);
  assert.equal(readFileSync(targetFile, "utf8"), "clean value\n");
  assert.equal(await runTaskGate("check", dir, entryCommand), 0);
});

function readBuildScript(packageDir: string): string {
  const parsed: unknown = JSON.parse(
    readFileSync(join(repositoryRoot, packageDir, "package.json"), "utf8"),
  );
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("scripts" in parsed) ||
    typeof parsed.scripts !== "object" ||
    parsed.scripts === null ||
    !("build" in parsed.scripts) ||
    typeof parsed.scripts.build !== "string"
  ) {
    assert.fail(`Missing build script in ${packageDir}/package.json`);
  }
  return parsed.scripts.build;
}

void test("package build scripts remove stale dist via Node without Unix rm in a spaced directory", (t) => {
  for (const packageDir of ["packages/lib", "packages/example"] as const) {
    const cleanStep = readBuildScript(packageDir).split("&&")[0]!.trim();

    const tempPkg = mkdtempSync(join(tmpdir(), "node clean dist "));
    t.after(() => {
      rmSync(tempPkg, { recursive: true, force: true });
    });
    const staleDir = join(tempPkg, "dist", "nested");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, "stale.js"), "// stale\n");

    const result = spawnSync(cleanStep, {
      cwd: tempPkg,
      shell: true,
      encoding: "utf8",
      env: envWithSinglePath(dirname(process.execPath)),
    });
    assert.equal(
      result.status,
      0,
      `${packageDir} build clean step failed without Unix tools: ${result.stderr}`,
    );
    assert.equal(existsSync(join(tempPkg, "dist")), false);
  }
});

void test("reports failure cleanly when Turbo binary cannot be spawned", async (t) => {
  const emptyDir = mkdtempSync(join(tmpdir(), "missing-turbo-"));
  t.after(() => {
    rmSync(emptyDir, { recursive: true, force: true });
  });

  assert.deepEqual(
    resolveTurboCommand(emptyDir, { platform: "win32", env: {} }),
    ["turbo"],
  );

  const missingCmd = [join(emptyDir, "nonexistent-turbo")] as const;
  const inspection = inspectTaskGate(
    "check",
    emptyDir,
    entryCommand,
    missingCmd,
  );
  assert.equal(
    inspection.diagnostics.some((line) =>
      line.includes("Failed to run Turbo native task directory query"),
    ),
    true,
  );
  assert.equal(
    await runTaskGate("check", emptyDir, entryCommand, missingCmd),
    1,
  );
});
