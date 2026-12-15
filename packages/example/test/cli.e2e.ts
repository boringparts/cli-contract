import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { queryCliContract } from "@boringparts/cli-contract";
import coreMetadata from "@boringparts/cli-contract/package.json" with { type: "json" };

import { cli } from "../src/index.ts";

function invoke(...argv: string[]) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../dist/main.js", import.meta.url)), ...argv],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

void test("help and version exit cleanly through a real process without app input", () => {
  const rootHelp = invoke("--help");
  assert.equal(rootHelp.status, 0);
  assert.equal(rootHelp.stderr, "");
  for (const fact of ["Usage", "Commands", "get", "logs", "validate"]) {
    assert.ok(rootHelp.stdout.includes(fact), fact);
  }

  const getHelp = invoke("get", "--help");
  assert.equal(getHelp.status, 0);
  assert.equal(getHelp.stderr, "");
  for (const fact of [
    "Usage",
    "user get [--output <mode>] <id>",
    "Arguments",
    "User identifier",
    "Options",
    "--help",
    "--output",
    "structured",
  ]) {
    assert.ok(getHelp.stdout.includes(fact), fact);
  }

  const logsHelp = invoke("logs", "--help");
  assert.equal(logsHelp.status, 0);
  assert.equal(logsHelp.stderr, "");
  assert.ok(logsHelp.stdout.includes("user logs"));

  const version = invoke("--version");
  assert.equal(version.status, 0);
  assert.equal(version.stdout, `${coreMetadata.version}\n`);
  assert.equal(version.stderr, "");
});

void test(
  "log NDJSON and text fragments stream UTF-8 with LF output across LF and CRLF stdin before EOF",
  { timeout: 5000 },
  async (t) => {
    async function verifyStream(
      mode: "structured" | "text",
      inputEol: "\n" | "\r\n",
    ) {
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../dist/main.js", import.meta.url)),
          "logs",
          ...(mode === "structured" ? ["--output", "structured"] : []),
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      t.after(() => {
        child.kill();
      });
      const finished = once(child, "close");
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const lines = createInterface({ input: child.stdout });
      t.after(() => lines.close());
      const records = lines[Symbol.asyncIterator]();
      async function nextLine() {
        const next = await records.next();
        assert.ok(!next.done);
        return next.value;
      }

      const firstMessage = "开始 🚀";
      const secondMessage = "就绪 αβ";
      child.stdin.write(`${firstMessage}${inputEol}`);
      if (mode === "structured") {
        assert.deepEqual(JSON.parse(await nextLine()), {
          schemaVersion: "3",
          command: "logs",
          outputMode: "structured",
          kind: "stream",
        });
        assert.deepEqual(JSON.parse(await nextLine()), {
          kind: "record",
          variant: "entry",
          data: { message: firstMessage },
        });
        assert.equal(
          stdout,
          `{"schemaVersion":"3","command":"logs","outputMode":"structured","kind":"stream"}\n{"kind":"record","variant":"entry","data":{"message":"${firstMessage}"}}\n`,
        );
      } else {
        assert.equal(await nextLine(), firstMessage);
        assert.equal(stdout, `${firstMessage}\n`);
      }
      assert.equal(child.exitCode, null);

      if (inputEol === "\r\n") {
        child.stdin.write(`${secondMessage}\r`);
        child.stdin.write("\n");
      } else {
        child.stdin.write(`${secondMessage}\n`);
      }
      if (mode === "structured") {
        assert.deepEqual(JSON.parse(await nextLine()), {
          kind: "record",
          variant: "entry",
          data: { message: secondMessage },
        });
      } else {
        assert.equal(await nextLine(), secondMessage);
      }
      child.stdin.end();
      if (mode === "structured") {
        assert.deepEqual(JSON.parse(await nextLine()), {
          kind: "streamSuccess",
        });
      }
      assert.equal((await records.next()).done, true);
      assert.deepEqual(await finished, [0, null]);
      assert.equal(stdout.includes("\r"), false);
      assert.equal(
        stdout,
        mode === "structured"
          ? `{"schemaVersion":"3","command":"logs","outputMode":"structured","kind":"stream"}\n{"kind":"record","variant":"entry","data":{"message":"${firstMessage}"}}\n{"kind":"record","variant":"entry","data":{"message":"${secondMessage}"}}\n{"kind":"streamSuccess"}\n`
          : `${firstMessage}\n${secondMessage}\n`,
      );
      assert.equal(stderr, "");
    }

    for (const inputEol of ["\n", "\r\n"] as const) {
      await verifyStream("structured", inputEol);
      await verifyStream("text", inputEol);
    }
  },
);

void test("declared examples drive the real lookup process and appear verbatim in help", () => {
  assert.equal(cli.manifest.schemaVersion, "7");
  const lookup = cli.manifest.commands.lookup;
  if (lookup === undefined || lookup.kind !== "command") {
    throw new Error("missing lookup executable command manifest");
  }
  const examples = lookup.examples;
  assert.equal(examples?.length, 2);
  const defaultExample = examples?.[0];
  const structuredExample = examples?.[1];
  assert.deepEqual(defaultExample?.argv, ["get", "--", "alice"]);
  assert.equal(defaultExample?.outputMode, undefined);
  assert.equal(Object.hasOwn(defaultExample ?? {}, "shell"), false);
  assert.deepEqual(structuredExample?.argv, [
    "get",
    "--output=structured",
    "--",
    "alice",
  ]);
  assert.equal(structuredExample?.outputMode, "structured");
  assert.equal(Object.hasOwn(structuredExample ?? {}, "shell"), false);

  const defaultResult = invoke(...(defaultExample?.argv ?? []));
  assert.equal(defaultResult.status, 0);
  assert.equal(defaultResult.stdout, "User profile\nAlice\n");
  assert.equal(defaultResult.stderr, "");

  const structuredResult = invoke(...(structuredExample?.argv ?? []));
  assert.equal(structuredResult.status, 0);
  assert.equal(structuredResult.stderr, "");
  const envelope = JSON.parse(structuredResult.stdout);
  assert.equal(envelope.command, "lookup");
  assert.equal(envelope.outputMode, "structured");
  assert.equal(envelope.kind, "data");
  assert.equal(envelope.variant, "found");
  assert.deepEqual(envelope.data, { name: "Alice" });

  const help = invoke("get", "--help");
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.ok(help.stdout.includes("Examples"));
  assert.ok(help.stdout.includes("  user get '--' alice\n"));
  assert.ok(
    help.stdout.includes("  user get '--output=structured' '--' alice\n"),
  );
});

void test("summary next links complete contract discovery through the real example process without business input", () => {
  const rootDirectory = queryCliContract(cli, { path: [] });
  assert.equal(rootDirectory.kind, "directory");
  if (rootDirectory.kind !== "directory") return;
  assert.equal(rootDirectory.schemaVersion, "7");
  const rootResult = invoke("--schema");
  assert.equal(rootResult.status, 0);
  assert.equal(rootResult.stderr, "");
  assert.deepEqual(JSON.parse(rootResult.stdout), rootDirectory);
  for (const child of rootDirectory.children) {
    const childResult = invoke(...child.nextArgv);
    assert.equal(childResult.status, 0, JSON.stringify(child.nextArgv));
    assert.equal(childResult.stderr, "");
    assert.deepEqual(
      JSON.parse(childResult.stdout),
      queryCliContract(cli, { path: child.path }),
    );
  }

  const summary = queryCliContract(cli, { path: ["get"] });
  assert.equal(summary.kind, "summary");
  if (summary.kind !== "summary") return;
  assert.equal(summary.schemaVersion, "7");
  assert.deepEqual(summary.examples, cli.manifest.commands.lookup.examples);

  const inputNext = summary.next.find((next) => next.target === "input");
  assert.ok(inputNext);
  assert.deepEqual(inputNext.argv, ["get", "--schema=input"]);
  const inputResult = invoke(...inputNext.argv);
  assert.equal(inputResult.status, 0);
  assert.equal(inputResult.stderr, "");
  assert.deepEqual(
    JSON.parse(inputResult.stdout),
    queryCliContract(cli, { path: ["get"], target: "input" }),
  );

  const successNext = summary.next.find(
    (next) => next.target === "success:structured",
  );
  assert.ok(successNext);
  const successResult = invoke(...successNext.argv);
  assert.equal(successResult.status, 0);
  assert.equal(successResult.stderr, "");
  assert.deepEqual(
    JSON.parse(successResult.stdout),
    queryCliContract(cli, { path: ["get"], target: "success:structured" }),
  );

  const help = invoke("get", "--help");
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.ok(help.stdout.includes("Contract discovery"));
  assert.ok(help.stdout.includes("--schema=input"));
  assert.ok(help.stdout.includes("--schema=success:structured"));
  assert.ok(help.stdout.includes(JSON.stringify(successNext.argv)));
  assert.equal(
    help.stdout.split(
      "Query command inputs, result contracts, and wire formats.",
    ).length - 1,
    1,
  );
});

void test("validate completions exit zero with empty stdout and stderr for --id and --email", () => {
  for (const argv of [
    ["validate", "--id", "alice"],
    ["validate", "--email", "alice@example.com"],
  ] as const) {
    const result = invoke(...argv);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

void test("the count constraint appears in both help and the process usage failure", () => {
  const help = invoke("validate", "--help");
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("--id, --email exactly 1"));
  assert.ok(
    help.stdout.includes("when all of --domain is present, require --email"),
  );
  assert.equal(help.stdout.includes("(atomic, structured)"), false);
  assert.equal(help.stdout.includes("(atomic, text)"), false);

  const result = invoke(
    "validate",
    "--id",
    "alice",
    "--email",
    "alice@example.com",
  );
  assert.equal(result.status, 64);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.endsWith("\n"), true);
  assert.equal(result.stderr.includes("\r"), false);
  assert.deepEqual(JSON.parse(result.stderr), {
    schemaVersion: "3",
    command: "validate",
    kind: "usageFailure",
    issues: [
      {
        code: "countConstraintViolation",
        min: 1,
        max: 1,
        presentFields: ["id", "email"],
        absentFields: [],
      },
    ],
    usage:
      "user validate [--output <mode>] [--id <id>] [--email <email>] [--domain <domain>]",
    helpArgv: ["user", "validate", "--help"],
  });
});

void test("a domain mismatch keeps the named application failure and exit status", () => {
  const result = invoke(
    "validate",
    "--email",
    "alice@elsewhere.com",
    "--domain",
    "example.com",
    "--output",
    "structured",
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    schemaVersion: "3",
    command: "validate",
    outputMode: "structured",
    kind: "failure",
    variant: "emailDomainMismatch",
    data: { email: "alice@elsewhere.com", domain: "example.com" },
  });
});

void test("lookup notFound writes blank-separated text or structured failure to stderr and exits non-zero", () => {
  const textResult = invoke("get", "bob");
  assert.equal(textResult.status, 1);
  assert.equal(textResult.stdout, "");
  assert.equal(
    textResult.stderr,
    "User bob not found\n\nCheck the user identifier\n",
  );

  const structuredResult = invoke("get", "bob", "--output", "structured");
  assert.equal(structuredResult.status, 1);
  assert.equal(structuredResult.stdout, "");
  assert.deepEqual(JSON.parse(structuredResult.stderr), {
    schemaVersion: "3",
    command: "lookup",
    outputMode: "structured",
    kind: "failure",
    variant: "notFound",
    data: { id: "bob" },
  });
});

void test("a missing argument returns a structured usage failure and the accurate help invocation", () => {
  const result = invoke("get");
  assert.equal(result.status, 64);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    schemaVersion: "3",
    command: "lookup",
    kind: "usageFailure",
    issues: [{ code: "missingRequiredField", field: "id" }],
    usage: "user get [--output <mode>] <id>",
    helpArgv: ["user", "get", "--help"],
  });
});
