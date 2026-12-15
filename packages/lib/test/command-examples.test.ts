import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  ContractDefinitionError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  text,
  type ContractSchema,
  type FieldDefinitions,
  type OutputExecutionFactory,
  type UsageConstraint,
} from "@boringparts/cli-contract";
import { z } from "zod";

import { englishHelpWording } from "./english-help.ts";

const validatedRawCounts: string[] = [];
let handlerCalls = 0;
const exampleInput = z
  .object({
    count: z.string(),
    enabled: z.boolean(),
    tags: z.array(z.string()),
    target: z.string(),
    paths: z.array(z.string()),
  })
  .superRefine(({ count }) => {
    validatedRawCounts.push(count);
  })
  .transform(({ count, ...rest }) => ({ ...rest, count: Number(count) }))
  .pipe(
    z.object({
      count: z.number().int(),
      enabled: z.boolean(),
      tags: z.array(z.string()),
      target: z.string(),
      paths: z.array(z.string()),
    }),
  );

function createCli(
  defaultOutputMode: "structured" | "text" = "structured",
  includeExamplesHeading = true,
) {
  const define = defineCli();
  const outputs = (
    mode: OutputExecutionFactory<"inspect", undefined, typeof exampleInput>,
  ) => ({
    default: defaultOutputMode,
    modes: {
      structured: mode
        .atomic({
          success: {
            kind: "completion",
          },
          failures: {},
          handler: ({ outcome }) => {
            handlerCalls += 1;
            return outcome.completion();
          },
        })
        .structured({
          description: "机器读取结果",
        }),
      text: mode
        .atomic({
          success: {
            kind: "completion",
          },
          failures: {},
          handler: ({ outcome }) => {
            handlerCalls += 1;
            return outcome.completion();
          },
        })
        .text({
          description: "供人阅读结果",
          success: () => text.silent,
          failures: {},
        }),
    },
  });

  return define({
    root: "workspace",
    help: helpCapability({
      headings: includeExamplesHeading
        ? { examples: "调用示例", supplement: "补充" }
        : { supplement: "补充" },
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      workspace: {
        kind: "rootGroup",
        name: "tool",
        description: "工作区工具",
      },
      tasks: {
        kind: "commandGroup",
        parent: "workspace",
        name: "task",
        description: "任务",
      },
      ...define.command("inspect")({
        kind: "command",
        parent: "tasks",
        name: "inspect",
        description: "检查输入",
        fields: {
          count: {
            kind: "valueOption",
            longOption: "--count",
            description: "数量",
          },
          enabled: {
            kind: "flag",
            longOption: "--enabled",
            negatedLongOption: "--no-enabled",
            description: "启用",
          },
          tags: {
            kind: "repeatableOption",
            longOption: "--tag",
            description: "标签",
          },
          target: { kind: "positional", description: "目标" },
          paths: { kind: "variadicPositional", description: "路径" },
        },
        input: exampleInput,
        outputs,
        examples: [
          {
            input: {
              count: "4",
              enabled: false,
              tags: [
                "space value",
                "single'quote",
                "$(printf injected)",
                "`printf other`",
                "-leading",
                "line\nbreak",
                "",
                "x=y",
              ],
              target: "-leading\nO'Ada",
              paths: ["--help", "-tail"],
            },
          },
          {
            input: {
              count: "5",
              enabled: true,
              tags: ["fixed mode"],
              target: "target",
              paths: ["path"],
            },
            outputMode: "text",
          },
        ],
        helpSupplement: text.lines(["保留自由补充说明"]),
      }),
    },
  });
}

function createDynamicCli(
  input: ContractSchema,
  fields: FieldDefinitions,
  example: unknown,
  usageConstraints?: readonly UsageConstraint[],
) {
  const define = defineCli();
  const outputs = (
    mode: OutputExecutionFactory<"check", undefined, ContractSchema>,
  ) => ({
    modes: {
      structured: mode
        .atomic({
          success: {
            kind: "completion",
          },
          failures: {},
          handler: ({ outcome }) => outcome.completion(),
        })
        .structured({
          description: "结构化结果",
        }),
    },
  });
  return Reflect.apply(define, undefined, [
    {
      root: "check",
      help: helpCapability({ wording: englishHelpWording }),
      usageFailureExitCode: 64,
      commands: {
        check: {
          kind: "rootCommand",
          name: "check",
          description: "检查样本",
          fields,
          input,
          outputs,
          ...(usageConstraints === undefined ? {} : { usageConstraints }),
          examples: [example],
        },
      },
    },
  ]);
}

function getExampleError(action: () => unknown): ContractDefinitionError {
  try {
    action();
  } catch (error) {
    if (error instanceof ContractDefinitionError) return error;
    throw error;
  }
  throw new Error("expected defineCli to reject invalid command examples");
}

function getExampleIssue(action: () => unknown) {
  const error = getExampleError(action);
  const issue = error.issues.find(
    (candidate) => candidate.code === "invalidCommandExample",
  );
  if (issue === undefined)
    throw new Error("missing command example definition diagnostic");
  return issue;
}

function createGroupWithExample() {
  const define = defineCli();
  const input = z.object({});
  const outputs = (
    mode: OutputExecutionFactory<"run", undefined, typeof input>,
  ) => ({
    modes: {
      structured: mode
        .atomic({
          success: {
            kind: "completion",
          },
          failures: {},
          handler: ({ outcome }) => outcome.completion(),
        })
        .structured({
          description: "结构化结果",
        }),
    },
  });
  return Reflect.apply(define, undefined, [
    {
      root: "tool",
      help: helpCapability({
        wording: {
          ...englishHelpWording,
          commandPlaceholder: "command",
        },
      }),
      usageFailureExitCode: 64,
      commands: {
        tool: {
          kind: "rootGroup",
          name: "tool",
          description: "工具",
          examples: [{ input: {} }],
        },
        tasks: {
          kind: "commandGroup",
          parent: "tool",
          name: "tasks",
          description: "任务",
        },
        ...define.command("run")({
          kind: "command",
          parent: "tasks",
          name: "run",
          description: "运行任务",
          input,
          outputs,
        }),
      },
    },
  ]);
}

void test("definition time validates typed examples and projects help and round-trippable POSIX lines from the same argv", async () => {
  const cli = createCli();
  assert.equal(handlerCalls, 0);
  assert.deepEqual(validatedRawCounts.slice(0, 2), ["4", "5"]);
  assert.equal(cli.manifest.schemaVersion, "7");

  const examples = cli.manifest.commands.inspect.examples;
  assert.deepEqual(examples, [
    {
      argv: [
        "task",
        "inspect",
        "--count=4",
        "--no-enabled",
        "--tag=space value",
        "--tag=single'quote",
        "--tag=$(printf injected)",
        "--tag=`printf other`",
        "--tag=-leading",
        "--tag=line\nbreak",
        "--tag=",
        "--tag=x=y",
        "--",
        "-leading\nO'Ada",
        "--help",
        "-tail",
      ],
    },
    {
      argv: [
        "task",
        "inspect",
        "--output=text",
        "--count=5",
        "--enabled",
        "--tag=fixed mode",
        "--",
        "target",
        "path",
      ],
      outputMode: "text",
    },
  ]);
  assert.equal(Object.hasOwn(examples?.[0] ?? {}, "shell"), false);
  assert.equal(Object.hasOwn(examples?.[1] ?? {}, "shell"), false);
  assert.equal(examples?.[0]?.outputMode, undefined);
  assert.equal(Object.isFrozen(examples), true);
  assert.equal(Object.isFrozen(examples?.[0]?.argv), true);

  const defaultInvocation = parseCliInvocation(cli, examples?.[0]?.argv ?? []);
  assert.deepEqual(defaultInvocation, {
    kind: "parsed",
    command: "inspect",
    input: {
      count: "4",
      enabled: false,
      tags: [
        "space value",
        "single'quote",
        "$(printf injected)",
        "`printf other`",
        "-leading",
        "line\nbreak",
        "",
        "x=y",
      ],
      target: "-leading\nO'Ada",
      paths: ["--help", "-tail"],
    },
    outputMode: "structured",
  });
  const fixedInvocation = parseCliInvocation(cli, examples?.[1]?.argv ?? []);
  assert.equal(fixedInvocation.kind, "parsed");
  if (fixedInvocation.kind === "parsed") {
    assert.equal(fixedInvocation.outputMode, "text");
    assert.deepEqual(fixedInvocation.input, {
      count: "5",
      enabled: true,
      tags: ["fixed mode"],
      target: "target",
      paths: ["path"],
    });
  }

  const writes: string[] = [];
  const termination = await executeCli(cli, {
    invocation: parseCliInvocation(cli, ["task", "inspect", "--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      writes.push(chunk);
    },
  });
  assert.deepEqual(termination, {
    kind: "help",
    command: "inspect",
    exitCode: 0,
  });
  const help = writes[0] ?? "";
  const examplesHeading = help.indexOf("调用示例\n");
  const supplementHeading = help.indexOf("补充\n");
  assert.ok(examplesHeading >= 0);
  assert.ok(supplementHeading > examplesHeading);
  assert.ok(help.includes("  保留自由补充说明"));

  const firstExample = examples?.[0];
  if (firstExample === undefined) throw new Error("missing command example");
  const expectedFirstHelpLine =
    "'tool' 'task' 'inspect' '--count=4' '--no-enabled' '--tag=space value' '--tag=single'\\''quote' '--tag=$(printf injected)' '--tag=`printf other`' '--tag=-leading' '--tag=line\nbreak' '--tag=' '--tag=x=y' '--' '-leading\nO'\\''Ada' '--help' '-tail'";
  const expectedSecondHelpLine =
    "'tool' 'task' 'inspect' '--output=text' '--count=5' '--enabled' '--tag=fixed mode' '--' 'target' 'path'";
  const displayedStart = help.indexOf(`  ${expectedFirstHelpLine}\n`);
  assert.ok(displayedStart >= 0);
  const displayedShell = help.slice(
    displayedStart + 2,
    displayedStart + 2 + expectedFirstHelpLine.length,
  );
  assert.equal(displayedShell, expectedFirstHelpLine);
  assert.ok(help.includes(`  ${expectedSecondHelpLine}\n`));
  const shellRoundTrip = spawnSync(
    "/bin/sh",
    ["-c", `set -- ${displayedShell}; printf '%s\\0' "$@"`],
    { encoding: "utf8" },
  );
  assert.equal(shellRoundTrip.status, 0, shellRoundTrip.stderr);
  assert.deepEqual(shellRoundTrip.stdout?.split("\0").slice(0, -1), [
    "tool",
    ...firstExample.argv,
  ]);

  const singleModeExample = createDynamicCli(
    z.object({ name: z.string() }),
    {
      name: {
        kind: "valueOption",
        longOption: "--name",
        description: "名字",
      },
    },
    { input: { name: "Ada" }, outputMode: "structured" },
  );
  assert.deepEqual(singleModeExample.manifest.commands.check?.examples?.[0], {
    argv: ["--output=structured", "--name=Ada"],
    outputMode: "structured",
  });

  let rootAndLeafHandlerCalls = 0;
  const defineNamed = defineCli();
  const rootNamedInput = z.object({
    verbose: z.boolean(),
    target: z.string(),
  });
  const namedRootCli = defineNamed({
    root: "inspectRoot",
    help: helpCapability({
      headings: { examples: "Examples" },
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      inspectRoot: {
        kind: "rootCommand",
        name: "inspect-cli",
        description: "Root executable command",
        fields: {
          verbose: {
            kind: "flag",
            longOption: "--verbose",
            negatedLongOption: "--no-verbose",
            description: "Verbose output",
          },
          target: { kind: "positional", description: "Target" },
        },
        input: rootNamedInput,
        outputs: (mode) => {
          const op = mode.atomic({
            success: { kind: "completion" },
            failures: {},
            handler: ({ outcome }) => {
              rootAndLeafHandlerCalls += 1;
              return outcome.completion();
            },
          });
          return {
            default: "structured",
            modes: {
              structured: op.structured({ description: "Structured" }),
              text: op.text({
                description: "Text",
                success: () => text.silent,
                failures: {},
              }),
            },
          };
        },
        examples: [
          { input: { verbose: true, target: "👩‍💻" } },
          { input: { verbose: false, target: "docs" }, outputMode: "text" },
        ],
      },
    },
  });
  assert.equal(namedRootCli.manifest.schemaVersion, "7");
  assert.deepEqual(namedRootCli.manifest.commands.inspectRoot.examples, [
    { argv: ["--verbose", "--", "👩‍💻"] },
    {
      argv: ["--output=text", "--no-verbose", "--", "docs"],
      outputMode: "text",
    },
  ]);
  assert.deepEqual(
    parseCliInvocation(
      namedRootCli,
      namedRootCli.manifest.commands.inspectRoot.examples?.[0]?.argv ?? [],
    ),
    {
      kind: "parsed",
      command: "inspectRoot",
      input: { verbose: true, target: "👩‍💻" },
      outputMode: "structured",
    },
  );
  assert.deepEqual(
    parseCliInvocation(
      namedRootCli,
      namedRootCli.manifest.commands.inspectRoot.examples?.[1]?.argv ?? [],
    ),
    {
      kind: "parsed",
      command: "inspectRoot",
      input: { verbose: false, target: "docs" },
      outputMode: "text",
    },
  );
  const rootHelpWrites: string[] = [];
  await executeCli(namedRootCli, {
    invocation: parseCliInvocation(namedRootCli, ["--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      rootHelpWrites.push(chunk);
    },
  });
  const rootHelp = rootHelpWrites[0] ?? "";
  const expectedRootFirstLine = "'inspect-cli' '--verbose' '--' '👩‍💻'";
  assert.ok(rootHelp.includes(`  ${expectedRootFirstLine}\n`));
  assert.ok(
    rootHelp.includes(
      "  'inspect-cli' '--output=text' '--no-verbose' '--' 'docs'\n",
    ),
  );
  const rootShellRoundTrip = spawnSync(
    "/bin/sh",
    ["-c", `set -- ${expectedRootFirstLine}; printf '%s\\0' "$@"`],
    { encoding: "utf8" },
  );
  assert.equal(rootShellRoundTrip.status, 0, rootShellRoundTrip.stderr);
  assert.deepEqual(rootShellRoundTrip.stdout?.split("\0").slice(0, -1), [
    "inspect-cli",
    ...(namedRootCli.manifest.commands.inspectRoot.examples?.[0]?.argv ?? []),
  ]);

  const defineAliasedLeaf = defineCli();
  const aliasedLeafCli = defineAliasedLeaf({
    root: "workspaceRoot",
    help: helpCapability({
      headings: { examples: "Examples" },
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      workspaceRoot: {
        kind: "rootGroup",
        name: "cli-tool",
        description: "Workspace",
      },
      ...defineAliasedLeaf.command("inspectItem")({
        kind: "command",
        parent: "workspaceRoot",
        name: "inspect",
        description: "Inspect item",
        fields: { target: { kind: "positional", description: "Target" } },
        input: z.object({ target: z.string() }),
        outputs: (mode) => ({
          modes: {
            structured: mode
              .atomic({
                success: { kind: "completion" },
                failures: {},
                handler: ({ outcome }) => {
                  rootAndLeafHandlerCalls += 1;
                  return outcome.completion();
                },
              })
              .structured({ description: "Structured" }),
          },
        }),
        examples: [{ input: { target: "item" } }],
      }),
    },
  });
  assert.deepEqual(aliasedLeafCli.manifest.commands.inspectItem.examples, [
    { argv: ["inspect", "--", "item"] },
  ]);
  assert.deepEqual(
    parseCliInvocation(
      aliasedLeafCli,
      aliasedLeafCli.manifest.commands.inspectItem.examples?.[0]?.argv ?? [],
    ),
    {
      kind: "parsed",
      command: "inspectItem",
      input: { target: "item" },
      outputMode: "structured",
    },
  );
  assert.equal(rootAndLeafHandlerCalls, 0);

  const changedDefault = createCli("text");
  const changedExamples = changedDefault.manifest.commands.inspect.examples;
  assert.deepEqual(changedExamples?.[0]?.argv, firstExample.argv);
  const changedDefaultInvocation = parseCliInvocation(
    changedDefault,
    changedExamples?.[0]?.argv ?? [],
  );
  assert.equal(changedDefaultInvocation.kind, "parsed");
  if (changedDefaultInvocation.kind === "parsed") {
    assert.equal(changedDefaultInvocation.outputMode, "text");
  }
  assert.equal(changedExamples?.[1]?.outputMode, "text");
  assert.deepEqual(changedExamples?.[1]?.argv, examples?.[1]?.argv);
  const changedFixedInvocation = parseCliInvocation(
    changedDefault,
    changedExamples?.[1]?.argv ?? [],
  );
  assert.equal(changedFixedInvocation.kind, "parsed");
  if (changedFixedInvocation.kind === "parsed") {
    assert.equal(changedFixedInvocation.outputMode, "text");
  }
  assert.equal(handlerCalls, 0);
});

void test("public defineCli rejects examples that cannot round-trip, fail constraints, or are rejected by the schema", () => {
  const stringField = {
    name: {
      kind: "valueOption",
      longOption: "--name",
      description: "名字",
    },
  } as const;
  const schemaRejected = getExampleError(() =>
    createDynamicCli(
      z.object({ name: z.string().min(3, "名字至少三个字符") }),
      stringField,
      { input: { name: "ab" } },
    ),
  );
  const rejected = schemaRejected.issues.find(
    (candidate) => candidate.code === "invalidCommandExample",
  );
  assert.ok(rejected);
  assert.equal(rejected.reason, "inputRejected");
  assert.match(schemaRejected.message, /名字至少三个字符.*name/);
  if (rejected.reason === "inputRejected") {
    assert.deepEqual(rejected.evidence, [
      { message: "名字至少三个字符", path: ["name"] },
    ]);
  }

  for (const outputMode of ["text", "toString"]) {
    const modeRejected = getExampleIssue(() =>
      createDynamicCli(z.object({ name: z.string() }), stringField, {
        input: { name: "Ada" },
        outputMode,
      }),
    );
    assert.equal(modeRejected.reason, "invalidOutputMode");
    if (modeRejected.reason === "invalidOutputMode") {
      assert.equal(modeRejected.received, outputMode);
    }
  }

  const unknownField = getExampleIssue(() =>
    createDynamicCli(z.object({ name: z.string() }), stringField, {
      input: { name: "Ada", extra: "not declared" },
    }),
  );
  assert.equal(unknownField.reason, "unknownField");
  assert.equal(unknownField.field, "extra");

  const constrained = getExampleIssue(() =>
    createDynamicCli(
      z.object({ first: z.string().optional(), second: z.string().optional() }),
      {
        first: {
          kind: "valueOption",
          longOption: "--first",
          description: "首项",
        },
        second: {
          kind: "valueOption",
          longOption: "--second",
          description: "次项",
        },
      },
      { input: {} },
      [{ kind: "count", fields: ["first", "second"], min: 1 }],
    ),
  );
  assert.equal(constrained.reason, "parseDidNotComplete");
  if (constrained.reason === "parseDidNotComplete") {
    assert.equal(
      constrained.usageIssues?.[0]?.code,
      "countConstraintViolation",
    );
  }

  const positionalGap = getExampleIssue(() =>
    createDynamicCli(
      z.object({ first: z.string().optional(), second: z.string().optional() }),
      {
        first: { kind: "positional", description: "首项" },
        second: { kind: "positional", description: "次项" },
      },
      { input: { second: "shifted" } },
    ),
  );
  assert.equal(positionalGap.reason, "rawInputMismatch");
  if (positionalGap.reason === "rawInputMismatch") {
    assert.deepEqual(positionalGap.mismatchedFields, ["first", "second"]);
  }

  for (const name of ["\0", "\ud800", "\udc00"]) {
    const unencodable = getExampleIssue(() =>
      createDynamicCli(z.object({ name: z.string() }), stringField, {
        input: { name },
      }),
    );
    assert.equal(unencodable.reason, "unencodableFieldValue");
  }

  const nulRootName = getExampleIssue(() => {
    const defineBadRoot = defineCli();
    const input = z.object({ name: z.string() });
    return Reflect.apply(defineBadRoot, undefined, [
      {
        root: "check",
        help: helpCapability({ wording: englishHelpWording }),
        usageFailureExitCode: 64,
        commands: {
          check: {
            kind: "rootCommand",
            name: "bad\0cli",
            description: "Check",
            fields: stringField,
            input,
            outputs: (
              mode: OutputExecutionFactory<"check", undefined, typeof input>,
            ) => ({
              modes: {
                structured: mode
                  .atomic({
                    success: { kind: "completion" },
                    failures: {},
                    handler: ({ outcome }) => outcome.completion(),
                  })
                  .structured({ description: "Structured" }),
              },
            }),
            examples: [{ input: { name: "Ada" } }],
          },
        },
      },
    ]);
  });
  assert.equal(nulRootName.reason, "unencodableFieldValue");

  const missingRequired = getExampleIssue(() =>
    createDynamicCli(z.object({ name: z.string() }), stringField, {
      input: {},
    }),
  );
  assert.equal(missingRequired.reason, "parseDidNotComplete");
  if (missingRequired.reason === "parseDidNotComplete") {
    assert.equal(
      missingRequired.usageIssues?.[0]?.code,
      "missingRequiredField",
    );
  }

  const missingInputShape = getExampleIssue(() =>
    createDynamicCli(z.object({ name: z.string() }), stringField, {
      outputMode: "structured",
    }),
  );
  assert.equal(missingInputShape.reason, "invalidShape");

  const defineMismatch = defineCli();
  const mismatchLeaf = defineMismatch.command("other")({
    kind: "command",
    parent: "tool",
    name: "other",
    description: "Other",
    fields: stringField,
    input: z.object({ name: z.string() }),
    outputs: (mode) => ({
      modes: {
        structured: mode
          .atomic({
            success: { kind: "completion" },
            failures: {},
            handler: ({ outcome }) => outcome.completion(),
          })
          .structured({ description: "Structured" }),
      },
    }),
    examples: [{ input: { name: "Ada" } }],
  });
  assert.throws(
    () =>
      Reflect.apply(defineMismatch, undefined, [
        {
          root: "tool",
          help: helpCapability({ wording: englishHelpWording }),
          usageFailureExitCode: 64,
          commands: {
            tool: { kind: "rootGroup", name: "tool", description: "Tool" },
            wrongKey: mismatchLeaf.other,
          },
        },
      ]),
    (error) =>
      error instanceof ContractDefinitionError &&
      error.issues.some(
        (issue) =>
          issue.code === "invalidOutputModes" &&
          issue.command === "wrongKey" &&
          issue.reason === "mismatchedCommand",
      ),
  );

  assert.throws(
    () => createGroupWithExample(),
    (error) =>
      error instanceof ContractDefinitionError &&
      error.issues.some(
        (issue) =>
          issue.code === "unknownDefinitionProperty" &&
          issue.path.join(".") === "commands.tool.examples",
      ),
  );
});

void test("example content still appears as its own segment when no examples heading is configured", async () => {
  const cli = createCli("structured", false);
  const writes: string[] = [];
  await executeCli(cli, {
    invocation: parseCliInvocation(cli, ["task", "inspect", "--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      writes.push(chunk);
    },
  });
  assert.doesNotMatch(writes[0] ?? "", /调用示例/);
  assert.match(writes[0] ?? "", /  'tool' 'task' 'inspect' '--count=4'/);
  assert.match(writes[0] ?? "", /\n\n补充\n/);
});
