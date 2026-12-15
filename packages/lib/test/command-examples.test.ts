import assert from "node:assert/strict";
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
  const expectedFirstJsonHeader = "  tool · JSON";
  const expectedFirstJsonArray = JSON.stringify(firstExample.argv);
  assert.ok(
    help.includes(
      `${expectedFirstJsonHeader}\n    ${expectedFirstJsonArray}\n`,
    ),
  );
  assert.deepEqual(JSON.parse(expectedFirstJsonArray), firstExample.argv);
  const expectedSecondHelpLine =
    "tool task inspect '--output=text' '--count=5' '--enabled' '--tag=fixed mode' '--' target path";
  assert.ok(help.includes(`  ${expectedSecondHelpLine}\n`));
  assert.deepEqual(parsePosixCommandLineOracle(expectedSecondHelpLine), [
    "tool",
    ...(examples?.[1]?.argv ?? []),
  ]);
  assert.deepEqual(parsePowerShellCommandLineOracle(expectedSecondHelpLine), [
    "tool",
    ...(examples?.[1]?.argv ?? []),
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
  const expectedRootFirstLine = "inspect-cli '--verbose' '--' '👩‍💻'";
  assert.ok(rootHelp.includes(`  ${expectedRootFirstLine}\n`));
  assert.ok(
    rootHelp.includes(
      "  inspect-cli '--output=text' '--no-verbose' '--' docs\n",
    ),
  );
  assert.deepEqual(parsePosixCommandLineOracle(expectedRootFirstLine), [
    "inspect-cli",
    ...(namedRootCli.manifest.commands.inspectRoot.examples?.[0]?.argv ?? []),
  ]);
  assert.deepEqual(parsePowerShellCommandLineOracle(expectedRootFirstLine), [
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
  assert.match(writes[0] ?? "", /\n\n {2}tool · JSON\n {4}\[/);
  assert.match(
    writes[0] ?? "",
    / {2}tool task inspect '--output=text' '--count=5' '--enabled' '--tag=fixed mode' '--' target path\n/,
  );
  assert.match(writes[0] ?? "", /\n\n补充\n/);

  const { help: headinglessGroupedHelp } = await projectRootCliExamplesHelp({
    rootName: "foo*bar",
    examples: [{ paths: ["O'Ada"] }, { paths: ["line\nbreak"] }],
  });
  assert.ok(
    headinglessGroupedHelp.includes(
      "\n\n  sh, Bash, Zsh\n    'foo*bar' '--' 'O'\\''Ada'\n  PowerShell 7.6 · foo*bar · JSON\n    [\"--\",\"O'Ada\"]\n  foo*bar · JSON\n    [\"--\",\"line\\nbreak\"]\n",
    ),
    headinglessGroupedHelp,
  );
});

const rootExampleInputSchema = z.object({
  tags: z.array(z.string()).optional(),
  paths: z.array(z.string()).optional(),
});

interface RootCliExampleSpec {
  readonly tags?: readonly [string, ...string[]];
  readonly paths?: readonly [string, ...string[]];
  readonly outputMode?: "structured" | "text";
}

function toNonEmptyTuple(
  items: readonly string[],
): [string, ...string[]] | undefined {
  const [first, ...rest] = items;
  return first === undefined ? undefined : [first, ...rest];
}

function rootExampleOutputs(
  mode: OutputExecutionFactory<"cmd", undefined, typeof rootExampleInputSchema>,
) {
  return {
    default: "structured" as const,
    modes: {
      structured: mode
        .atomic({
          success: { kind: "completion" },
          failures: {},
          handler: ({ outcome }) => outcome.completion(),
        })
        .structured({ description: "Structured" }),
      text: mode
        .atomic({
          success: { kind: "completion" },
          failures: {},
          handler: ({ outcome }) => outcome.completion(),
        })
        .text({
          description: "Text",
          success: () => text.silent,
          failures: {},
        }),
    },
  };
}

async function projectRootCliExamplesHelp(options: {
  readonly rootName: string;
  readonly examples: readonly RootCliExampleSpec[];
  readonly examplesHeading?: string;
}): Promise<{
  readonly help: string;
  readonly argvs: readonly (readonly string[])[];
}> {
  const define = defineCli();

  const cli = define({
    root: "cmd",
    help: helpCapability({
      ...(options.examplesHeading === undefined
        ? {}
        : { headings: { examples: options.examplesHeading } }),
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      cmd: {
        kind: "rootCommand",
        name: options.rootName,
        description: "Inspect",
        fields: {
          tags: {
            kind: "repeatableOption",
            longOption: "--tag",
            description: "Tags",
          },
          paths: {
            kind: "variadicPositional",
            description: "Paths",
          },
        },
        input: rootExampleInputSchema,
        outputs: rootExampleOutputs,
        examples: options.examples.map((example) => {
          const tags =
            example.tags === undefined
              ? undefined
              : toNonEmptyTuple(example.tags);
          const paths =
            example.paths === undefined
              ? undefined
              : toNonEmptyTuple(example.paths);
          return {
            input: {
              ...(tags === undefined ? {} : { tags }),
              ...(paths === undefined ? {} : { paths }),
            },
            ...(example.outputMode === undefined
              ? {}
              : { outputMode: example.outputMode }),
          };
        }),
      },
    },
  });

  const argvs = (cli.manifest.commands.cmd.examples ?? []).map(
    (item) => item.argv,
  );
  const writes: string[] = [];
  const termination = await executeCli(cli, {
    invocation: parseCliInvocation(cli, ["--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      writes.push(chunk);
    },
  });
  assert.deepEqual(termination, {
    kind: "help",
    command: "cmd",
    exitCode: 0,
  });
  return { help: writes.join(""), argvs };
}

void test("help projects shared lines, per-shell quoting, PowerShell-only JSON, and universal JSON from rootName and argv", async () => {
  const define = defineCli();
  const input = z.object({
    tags: z.array(z.string()).optional(),
    value: z.string(),
  });
  const portableCli = define({
    root: "app",
    help: helpCapability({
      headings: { examples: "Examples" },
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      app: {
        kind: "rootGroup",
        name: "user",
        description: "User tool",
      },
      ...define.command("get")({
        kind: "command",
        parent: "app",
        name: "get",
        description: "Get item",
        fields: {
          tags: {
            kind: "repeatableOption",
            longOption: "--tag",
            description: "Tags",
          },
          value: { kind: "positional", description: "Value" },
        },
        input,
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
        examples: [
          { input: { value: "alice" } },
          { input: { tags: ["", "$HOME"], value: "C:\\Users\\Alice\\" } },
          { input: { value: "O'Ada" } },
          { input: { value: "O’Ada" } },
          { input: { value: "--%" } },
          { input: { value: "~/docs" } },
          { input: { value: "~\\docs" } },
          { input: { value: "~" } },
          { input: { value: "line\nbreak" } },
          { input: { value: "tab\tvalue" } },
          { input: { value: "esc\x1b[31m" } },
          { input: { value: "c1\x9b31m" } },
          { input: { value: "sep\u2028end" } },
          { input: { value: "👩‍💻" } },
        ],
      }),
    },
  });

  assert.equal(portableCli.manifest.commands.get.examples?.length, 14);
  assert.deepEqual(portableCli.manifest.commands.get.examples?.[4]?.argv, [
    "get",
    "--",
    "--%",
  ]);
  assert.deepEqual(portableCli.manifest.commands.get.examples?.[5]?.argv, [
    "get",
    "--",
    "~/docs",
  ]);
  assert.deepEqual(portableCli.manifest.commands.get.examples?.[8]?.argv, [
    "get",
    "--",
    "line\nbreak",
  ]);
  assert.deepEqual(portableCli.manifest.commands.get.examples?.[11]?.argv, [
    "get",
    "--",
    "c1\x9b31m",
  ]);
  assert.deepEqual(portableCli.manifest.commands.get.examples?.[12]?.argv, [
    "get",
    "--",
    "sep\u2028end",
  ]);

  const writes: string[] = [];
  await executeCli(portableCli, {
    invocation: parseCliInvocation(portableCli, ["get", "--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      writes.push(chunk);
    },
  });
  const help = writes[0] ?? "";

  // 1. Shared single-line examples without shell labels
  assert.ok(help.includes("  user get '--' alice\n"), help);
  assert.ok(
    help.includes(
      "  user get '--tag=' '--tag=$HOME' '--' 'C:\\Users\\Alice\\'\n",
    ),
    help,
  );
  assert.ok(help.includes("  user get '--' '👩‍💻'\n"), help);

  // 2. Per-shell quoting (ASCII single quote and curly single quote)
  assert.ok(
    help.includes(
      "  sh, Bash, Zsh\n    user get '--' 'O'\\''Ada'\n  PowerShell 7.6\n    user get '--' 'O''Ada'\n",
    ),
    help,
  );
  assert.ok(
    help.includes(
      "  sh, Bash, Zsh\n    user get '--' 'O’Ada'\n  PowerShell 7.6\n    user get '--' 'O'’Ada'\n",
    ),
    help,
  );

  // 3. PowerShell-only JSON fallback
  for (const psOnlyToken of ["--%", "~/docs", "~\\docs", "~"]) {
    assert.ok(
      help.includes(
        `  sh, Bash, Zsh\n    user get '--' '${psOnlyToken}'\n  PowerShell 7.6 · user · JSON\n    ${JSON.stringify(["get", "--", psOnlyToken])}\n`,
      ),
      help,
    );
  }

  // 4. Universal JSON fallback (C0, DEL/C1, U+2028/U+2029)
  assert.ok(
    help.includes('  user · JSON\n    ["get","--","line\\nbreak"]\n'),
    help,
  );
  assert.ok(
    help.includes('  user · JSON\n    ["get","--","tab\\tvalue"]\n'),
    help,
  );
  assert.ok(
    help.includes('  user · JSON\n    ["get","--","esc\\u001b[31m"]\n'),
    help,
  );
  assert.ok(
    help.includes('  user · JSON\n    ["get","--","c1\\u009b31m"]\n'),
    help,
  );
  assert.ok(
    help.includes('  user · JSON\n    ["get","--","sep\\u2028end"]\n'),
    help,
  );

  // 5. Root name handling across ordinary, reserved, multi-word, wildcard/tilde, and special JSON headers
  for (const [rootName, example, expectedFragment] of [
    [
      "node ./cli.js",
      { paths: ["alice"] },
      "  sh, Bash, Zsh\n    'node ./cli.js' '--' alice\n  PowerShell 7.6\n    & 'node ./cli.js' '--' alice\n",
    ],
    [
      "repeat",
      {},
      "  sh, Bash, Zsh\n    'repeat'\n  PowerShell 7.6\n    & 'repeat'\n",
    ],
    [
      "foo*bar",
      { paths: ["alice"] },
      "  sh, Bash, Zsh\n    'foo*bar' '--' alice\n  PowerShell 7.6 · foo*bar · JSON\n    [\"--\",\"alice\"]\n",
    ],
    [
      "~/tool",
      { paths: ["alice"] },
      "  sh, Bash, Zsh\n    '~/tool' '--' alice\n  PowerShell 7.6 · ~/tool · JSON\n    [\"--\",\"alice\"]\n",
    ],
    [
      "a · b",
      { paths: ["line\nbreak"] },
      '  "a · b" · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      "tool\nname",
      { paths: ["alice"] },
      '  "tool\\nname" · JSON\n    ["--","alice"]\n',
    ],
    [
      " spaced ",
      { paths: ["line\nbreak"] },
      '  " spaced " · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      'say "hi"',
      { paths: ["line\nbreak"] },
      '  "say \\"hi\\"" · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      "C:\\bin\\cli",
      { paths: ["line\nbreak"] },
      '  "C:\\\\bin\\\\cli" · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      "a ·",
      { paths: ["line\nbreak"] },
      '  "a ·" · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      "· b",
      { paths: ["line\nbreak"] },
      '  "· b" · JSON\n    ["--","line\\nbreak"]\n',
    ],
    [
      "·",
      { paths: ["line\nbreak"] },
      '  "·" · JSON\n    ["--","line\\nbreak"]\n',
    ],
  ] as const) {
    const { help: rootSpecificHelp } = await projectRootCliExamplesHelp({
      rootName,
      examples: [example],
      examplesHeading: "Examples",
    });
    assert.ok(
      rootSpecificHelp.includes(expectedFragment),
      `Expected ${JSON.stringify(expectedFragment)} in:\n${rootSpecificHelp}`,
    );
  }
});

void test("defineCli preserves display-restricted valid examples and projects cross-shell lines for copyable special tokens and reserved roots", async () => {
  const defineCopyable = defineCli();
  const copyableInput = z.object({
    tags: z.array(z.string()),
    target: z.string(),
    paths: z.array(z.string()),
  });
  const copyableTags = [
    "space value",
    "single'quote",
    "curly’quote",
    "$(printf injected)",
    "`printf other`",
    "-leading",
    "",
    "x=y",
    "$HOME",
    "*.ts",
    "C:\\Users\\Alice\\",
    "\\\\server\\share\\file",
    "~",
    "~/docs",
  ] as const;
  const copyableCli = defineCopyable({
    root: "repeat",
    help: helpCapability({
      headings: { examples: "Examples" },
      wording: englishHelpWording,
    }),
    usageFailureExitCode: 64,
    commands: {
      repeat: {
        kind: "rootCommand",
        name: "repeat",
        description: "Test reserved root name and copyable boundary tokens",
        fields: {
          tags: {
            kind: "repeatableOption",
            longOption: "--tag",
            description: "Tags",
          },
          target: { kind: "positional", description: "Target" },
          paths: { kind: "variadicPositional", description: "Paths" },
        },
        input: copyableInput,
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
        examples: [
          {
            input: {
              tags: [...copyableTags],
              target: "O'Ada",
              paths: ["--%", "--help", "-tail", "👩‍💻", ""],
            },
          },
          {
            input: {
              tags: ["line\nbreak", "esc\x1b[31m", "csi\x9b31m", "u2028\u2028"],
              target: "plain",
              paths: ["~\\path"],
            },
          },
        ],
      },
    },
  });

  const manifestExamples = copyableCli.manifest.commands.repeat.examples;
  assert.equal(manifestExamples?.length, 2);
  assert.equal(manifestExamples?.[1]?.argv.includes("--tag=line\nbreak"), true);
  assert.equal(manifestExamples?.[1]?.argv.includes("--tag=esc\x1b[31m"), true);

  const writes: string[] = [];
  await executeCli(copyableCli, {
    invocation: parseCliInvocation(copyableCli, ["--help"]),
    dependencies: undefined,
    write: ({ chunk }) => {
      writes.push(chunk);
    },
  });
  const help = writes[0] ?? "";
  const firstExampleArgv = manifestExamples?.[0]?.argv ?? [];
  const posixGroupMatch = help.match(/  sh, Bash, Zsh\n    (.+)\n/);
  assert.ok(posixGroupMatch?.[1], help);
  const posixLine = posixGroupMatch[1];
  assert.ok(posixLine.startsWith("'repeat' "), posixLine);
  assert.ok(help.includes("  PowerShell 7.6 · repeat · JSON\n"));

  const secondExampleArgv = manifestExamples?.[1]?.argv ?? [];
  assert.deepEqual(parsePosixCommandLineOracle(posixLine), [
    "repeat",
    ...firstExampleArgv,
  ]);
  assert.ok(
    help.includes(
      '  repeat · JSON\n    ["--tag=line\\nbreak","--tag=esc\\u001b[31m","--tag=csi\\u009b31m","--tag=u2028\\u2028","--","plain","~\\\\path"]\n',
    ),
    help,
  );
  verifyRenderedExamplesInvariants(help, "repeat", [
    firstExampleArgv,
    secondExampleArgv,
  ]);

  // Also test reserved root names defined through public defineCli across POSIX/Bash/Zsh/PowerShell.
  for (const reservedRoot of [
    "if",
    "IF",
    "for",
    "foreach",
    "nocorrect",
    "noglob",
    "end",
    "switch",
    "123cli",
  ]) {
    const defineRoot = defineCli();
    const simpleInput = z.object({ id: z.string() });
    const rootCli = defineRoot({
      root: "cmd",
      help: helpCapability({
        headings: { examples: "Examples" },
        wording: englishHelpWording,
      }),
      usageFailureExitCode: 64,
      commands: {
        cmd: {
          kind: "rootCommand",
          name: reservedRoot,
          description: "Reserved root check",
          fields: { id: { kind: "positional", description: "Id" } },
          input: simpleInput,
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
          examples: [{ input: { id: "alice" } }],
        },
      },
    });
    const rootWrites: string[] = [];
    await executeCli(rootCli, {
      invocation: parseCliInvocation(rootCli, ["--help"]),
      dependencies: undefined,
      write: ({ chunk }) => {
        rootWrites.push(chunk);
      },
    });
    assert.ok(
      (rootWrites[0] ?? "").includes(
        `  sh, Bash, Zsh\n    '${reservedRoot}' '--' alice\n  PowerShell 7.6\n    & '${reservedRoot}' '--' alice\n`,
      ),
      rootWrites[0],
    );
  }
});

const oracleBareSafePattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function assertNoControlOrLineSeparators(
  textValue: string,
  label: string,
): void {
  for (let index = 0; index < textValue.length; index += 1) {
    const code = textValue.charCodeAt(index);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      throw new Error(
        `${label} contains forbidden control/separator U+${code.toString(16).padStart(4, "0")}`,
      );
    }
  }
}

function parsePosixCommandLineOracle(line: string): string[] {
  assertNoControlOrLineSeparators(line, "POSIX line");
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    if (tokens.length > 0) {
      if (line[index] !== " ") {
        throw new Error(`Expected single space before token ${tokens.length}`);
      }
      index += 1;
    }
    if (index >= line.length) {
      throw new Error("Trailing space in POSIX command line");
    }
    let token = "";
    const startedBare = line[index] !== "'" && line[index] !== "\\";
    if (startedBare) {
      const start = index;
      while (index < line.length && line[index] !== " ") {
        index += 1;
      }
      token = line.slice(start, index);
      if (!oracleBareSafePattern.test(token)) {
        throw new Error(`Unsafe bare POSIX token: ${JSON.stringify(token)}`);
      }
      tokens.push(token);
      continue;
    }
    while (index < line.length && line[index] !== " ") {
      if (line[index] === "'") {
        index += 1;
        const quoteStart = index;
        while (index < line.length && line[index] !== "'") {
          index += 1;
        }
        if (index >= line.length) {
          throw new Error("Unterminated POSIX single quote");
        }
        token += line.slice(quoteStart, index);
        index += 1;
      } else if (line[index] === "\\" && line[index + 1] === "'") {
        token += "'";
        index += 2;
      } else {
        throw new Error(
          `Unexpected character ${JSON.stringify(line[index])} in quoted POSIX token`,
        );
      }
    }
    tokens.push(token);
  }
  return tokens;
}

function isPowerShellSingleQuoteChar(ch: string | undefined): boolean {
  return (
    ch === "'" ||
    ch === "\u2018" ||
    ch === "\u2019" ||
    ch === "\u201a" ||
    ch === "\u201b"
  );
}

function readPowerShellSingleQuotedToken(
  line: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  if (line[startIndex] !== "'") {
    throw new Error("Expected opening ASCII single quote in PowerShell token");
  }
  let index = startIndex + 1;
  let value = "";
  while (index < line.length) {
    const ch = line[index];
    if (isPowerShellSingleQuoteChar(ch)) {
      const next = line[index + 1];
      if (isPowerShellSingleQuoteChar(next)) {
        value += next;
        index += 2;
        continue;
      }
      if (ch !== "'") {
        throw new Error(
          `Curly single quote U+${ch?.charCodeAt(0).toString(16)} closed PowerShell string prematurely`,
        );
      }
      return { value, nextIndex: index + 1 };
    }
    value += ch;
    index += 1;
  }
  throw new Error("Unterminated PowerShell single-quoted string");
}

function parsePowerShellCommandLineOracle(line: string): string[] {
  assertNoControlOrLineSeparators(line, "PowerShell line");
  const tokens: string[] = [];
  let index = 0;

  // Command position (index 0)
  if (line.startsWith("& ")) {
    index = 2;
    const parsedCmd = readPowerShellSingleQuotedToken(line, index);
    tokens.push(parsedCmd.value);
    index = parsedCmd.nextIndex;
  } else {
    while (index < line.length && line[index] !== " ") {
      index += 1;
    }
    const bareCmd = line.slice(0, index);
    if (!oracleBareSafePattern.test(bareCmd)) {
      throw new Error(`Unsafe bare PowerShell command: ${bareCmd}`);
    }
    tokens.push(bareCmd);
  }

  if (tokens[0] !== undefined) {
    if (tokens[0].startsWith("~") || /[*?[\]]/.test(tokens[0])) {
      throw new Error(
        `PowerShell command discovery cannot resolve literal rootName: ${tokens[0]}`,
      );
    }
  }

  while (index < line.length) {
    if (line[index] !== " ") {
      throw new Error("Expected single space between PowerShell arguments");
    }
    index += 1;
    if (index >= line.length) {
      throw new Error("Trailing space in PowerShell command line");
    }
    if (line[index] === "'") {
      const parsedArg = readPowerShellSingleQuotedToken(line, index);
      tokens.push(parsedArg.value);
      index = parsedArg.nextIndex;
    } else {
      const start = index;
      while (index < line.length && line[index] !== " ") {
        index += 1;
      }
      const bareArg = line.slice(start, index);
      if (!oracleBareSafePattern.test(bareArg)) {
        throw new Error(`Unsafe bare PowerShell arg: ${bareArg}`);
      }
      tokens.push(bareArg);
    }
  }

  for (const arg of tokens.slice(1)) {
    if (
      arg === "--%" ||
      arg === "~" ||
      arg.startsWith("~/") ||
      arg.startsWith("~\\")
    ) {
      throw new Error(
        `PowerShell NativeCommandParameterBinder mutates or intercepts argument: ${arg}`,
      );
    }
  }
  return tokens;
}

function parseExamplesSectionLines(helpText: string): readonly string[] {
  const marker = "\nExamples\n";
  const markerIndex = helpText.indexOf(marker);
  if (markerIndex < 0) {
    throw new Error("Missing Examples heading in rendered help");
  }
  const rest = helpText.slice(markerIndex + marker.length);
  const nextSectionIndex = rest.indexOf("\n\n");
  const section =
    nextSectionIndex >= 0
      ? rest.slice(0, nextSectionIndex)
      : rest.replace(/\n$/, "");
  return section.split("\n");
}

function decodeJsonHeaderRootOracle(rootSegment: string): string {
  if (rootSegment.startsWith('"')) {
    const decoded: unknown = JSON.parse(rootSegment);
    if (typeof decoded !== "string") {
      throw new Error("Expected JSON string header root");
    }
    return decoded;
  }
  if (
    rootSegment.length === 0 ||
    rootSegment.trim() !== rootSegment ||
    rootSegment.includes('"') ||
    rootSegment.includes("\\") ||
    rootSegment.includes(" · ") ||
    rootSegment.startsWith("· ") ||
    rootSegment.endsWith(" ·") ||
    rootSegment === "·"
  ) {
    throw new Error(
      `Ambiguous unescaped JSON header root: ${JSON.stringify(rootSegment)}`,
    );
  }
  assertNoControlOrLineSeparators(rootSegment, "JSON header root");
  return rootSegment;
}

function verifyRenderedExamplesInvariants(
  help: string,
  rootName: string,
  expectedArgvs: readonly (readonly string[])[],
): void {
  const lines = parseExamplesSectionLines(help);
  const expectedShellOrder = ["sh", "Bash", "Zsh", "PowerShell 7.6"] as const;
  const expectedShellSet = new Set<string>(expectedShellOrder);
  let lineIndex = 0;

  for (const argv of expectedArgvs) {
    const line = lines[lineIndex];
    if (
      line === undefined ||
      !line.startsWith("  ") ||
      line.startsWith("    ")
    ) {
      throw new Error(
        `Malformed example entry at line ${lineIndex}: ${JSON.stringify(lines)}`,
      );
    }

    const nextLine = lines[lineIndex + 1];
    // Case A: Single unlabelled command line (all 4 targets identical)
    if (nextLine === undefined || !nextLine.startsWith("    ")) {
      const command = line.slice(2);
      assert.deepEqual(parsePosixCommandLineOracle(command), [
        rootName,
        ...argv,
      ]);
      assert.deepEqual(parsePowerShellCommandLineOracle(command), [
        rootName,
        ...argv,
      ]);
      lineIndex += 1;
      continue;
    }

    // Case B: Single universal JSON block (all 4 targets degraded)
    if (
      line.endsWith(" · JSON") &&
      (line.slice(2).startsWith('"') ||
        !expectedShellOrder.some((shell) =>
          line.slice(2).startsWith(`${shell} · `),
        ))
    ) {
      const header = line.slice(2);
      const body = nextLine.slice(4);
      assertNoControlOrLineSeparators(header, "universal JSON header");
      assertNoControlOrLineSeparators(body, "universal JSON body");
      const rootSegment = header.slice(0, -" · JSON".length);
      assert.equal(decodeJsonHeaderRootOracle(rootSegment), rootName);
      assert.deepEqual(JSON.parse(body), argv);
      lineIndex += 2;
      continue;
    }

    // Case C: Grouped detail entries covering every shell once in canonical order
    const seenShells = new Set<string>();
    const seenGroupKeys = new Set<string>();
    while (seenShells.size < expectedShellOrder.length) {
      const headerLine = lines[lineIndex];
      const bodyLine = lines[lineIndex + 1];
      if (
        headerLine === undefined ||
        bodyLine === undefined ||
        !headerLine.startsWith("  ") ||
        headerLine.startsWith("    ") ||
        !bodyLine.startsWith("    ")
      ) {
        throw new Error(`Malformed grouped pair: ${JSON.stringify(lines)}`);
      }
      const header = headerLine.slice(2);
      const body = bodyLine.slice(4);
      assertNoControlOrLineSeparators(header, "grouped header");
      assertNoControlOrLineSeparators(body, "grouped body");

      if (header.endsWith(" · JSON")) {
        const withoutSuffix = header.slice(0, -" · JSON".length);
        const sepIndex = withoutSuffix.indexOf(" · ");
        assert.ok(
          sepIndex > 0,
          `Missing shell separator in JSON header: ${header}`,
        );
        const shells = withoutSuffix.slice(0, sepIndex).split(", ");
        const rootSegment = withoutSuffix.slice(sepIndex + 3);
        assert.equal(decodeJsonHeaderRootOracle(rootSegment), rootName);
        assert.deepEqual(JSON.parse(body), argv);
        const groupKey = `json:${rootSegment}\0${body}`;
        assert.equal(seenGroupKeys.has(groupKey), false);
        seenGroupKeys.add(groupKey);
        for (const shell of shells) {
          assert.ok(expectedShellSet.has(shell));
          assert.equal(seenShells.has(shell), false);
          seenShells.add(shell);
        }
      } else {
        const groupKey = `cmd:${body}`;
        assert.equal(seenGroupKeys.has(groupKey), false);
        seenGroupKeys.add(groupKey);
        const shells = header.split(", ");
        for (const shell of shells) {
          assert.ok(expectedShellSet.has(shell));
          assert.equal(seenShells.has(shell), false);
          seenShells.add(shell);
          if (shell === "PowerShell 7.6") {
            assert.deepEqual(parsePowerShellCommandLineOracle(body), [
              rootName,
              ...argv,
            ]);
          } else {
            assert.deepEqual(parsePosixCommandLineOracle(body), [
              rootName,
              ...argv,
            ]);
          }
        }
      }
      lineIndex += 2;
    }

    assert.deepEqual(
      expectedShellOrder.filter((shell) => seenShells.has(shell)),
      [...expectedShellOrder],
    );
  }

  assert.equal(lineIndex, lines.length);
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

async function shrinkFailingExampleSpec(
  rootName: string,
  spec: RootCliExampleSpec,
  check: (
    candidateRoot: string,
    candidateSpec: RootCliExampleSpec,
  ) => Promise<void>,
): Promise<RootCliExampleSpec> {
  let current = spec;
  const fails = async (candidate: RootCliExampleSpec): Promise<boolean> => {
    try {
      await check(rootName, candidate);
      return false;
    } catch {
      return true;
    }
  };

  if (current.outputMode !== undefined) {
    const withoutOutput = {
      ...(current.tags === undefined ? {} : { tags: current.tags }),
      ...(current.paths === undefined ? {} : { paths: current.paths }),
    };
    if (await fails(withoutOutput)) {
      current = withoutOutput;
    }
  }

  let tags = [...(current.tags ?? [])];
  let reduced = true;
  while (reduced && tags.length > 0) {
    reduced = false;
    for (let index = 0; index < tags.length; index += 1) {
      const candidateTags = [...tags.slice(0, index), ...tags.slice(index + 1)];
      const tagTuple = toNonEmptyTuple(candidateTags);
      const candidate: RootCliExampleSpec = {
        ...(tagTuple === undefined ? {} : { tags: tagTuple }),
        ...(current.paths === undefined ? {} : { paths: current.paths }),
        ...(current.outputMode === undefined
          ? {}
          : { outputMode: current.outputMode }),
      };
      if (await fails(candidate)) {
        tags = candidateTags;
        current = candidate;
        reduced = true;
        break;
      }
    }
  }

  let paths = current.paths === undefined ? undefined : [...current.paths];
  reduced = true;
  while (reduced && paths !== undefined && paths.length > 0) {
    reduced = false;
    for (let index = 0; index < paths.length; index += 1) {
      const candidatePaths = [
        ...paths.slice(0, index),
        ...paths.slice(index + 1),
      ];
      const pathTuple = toNonEmptyTuple(candidatePaths);
      const candidate: RootCliExampleSpec = {
        ...(current.tags === undefined ? {} : { tags: current.tags }),
        ...(current.outputMode === undefined
          ? {}
          : { outputMode: current.outputMode }),
        ...(pathTuple === undefined ? {} : { paths: pathTuple }),
      };
      if (await fails(candidate)) {
        paths = candidatePaths.length > 0 ? candidatePaths : undefined;
        current = candidate;
        reduced = true;
        break;
      }
    }
  }
  return current;
}

void test("fixed-seed generative combinations and named boundary matrix satisfy POSIX, PowerShell 7.6, and JSON round-trip invariants through public defineCli", async () => {
  const seed = 0x5eed0601;
  const nextRandom = createMulberry32(seed);
  const pick = <T>(items: readonly T[]): T => {
    const selected = items[Math.floor(nextRandom() * items.length)];
    if (selected === undefined) throw new Error("empty generator pool");
    return selected;
  };

  const rootNames = [
    "user",
    "my-cli",
    "tool_1",
    "node ./cli.js",
    "my tool",
    "repeat",
    "foreach",
    "end",
    "nocorrect",
    "noglob",
    "switch",
    "IF",
    "if",
    "123cli",
    "O'Tool",
    "O’Tool",
    "foo*bar",
    "foo?bar",
    "foo[0]",
    "~cli",
    "~/bin/cli",
    "~\\bin\\cli",
    "tool\nname",
    "a · b",
    "a ·",
    "· b",
    "·",
    " spaced ",
    'say "hi"',
    "C:\\bin\\cli",
  ] as const;

  const specialValues = [
    "",
    " ",
    "two  spaces",
    "alice",
    "fixed-mode",
    "--",
    "--%",
    "--%foo",
    "--flag=--%",
    "~",
    "~/docs",
    "~\\docs",
    "~alice",
    "--path=~/docs",
    "'",
    "''",
    "O'Ada",
    "'leading",
    "trailing'",
    "O’Ada",
    "‘left’",
    "‚low‚",
    "‛high‛",
    "'‘’‚‛",
    '"double"',
    "“curly double”",
    'a\\"b',
    '\\"',
    "\\",
    "\\\\",
    "C:\\Users\\Alice\\",
    "D:\\Program Files (x86)\\App\\",
    "\\\\server\\share\\file.txt",
    "\\\\?\\C:\\path\\",
    "$HOME",
    "${HOME}",
    "$(printf injected)",
    "`printf other`",
    "$env:PATH",
    "@(1,2)",
    "*.ts",
    "file?.txt",
    "[a-z]",
    "a;b|c&d>e<f",
    "!history",
    "#comment",
    "-leading",
    "--help",
    "-",
    "0x10",
    "1e3",
    "123",
    "中文参数",
    "👩‍💻",
    "👨‍👩‍👧‍👦",
    "❤️",
    "café",
    "emoji 👩‍💻 & 中文",
    "line\nbreak",
    "crlf\r\nvalue",
    "cr\rvalue",
    "tab\tvalue",
    "esc\x1b[31m",
    "del\x7f",
    "nel\x85",
    "csi\x9b31m",
    "lsep\u2028",
    "psep\u2029",
  ] as const;

  // Named boundary suite covering every required token class and display form with direct literal expectations
  const namedLiteralCases: ReadonlyArray<{
    readonly rootName: string;
    readonly spec: RootCliExampleSpec;
    readonly expectedExamplesBlock: string;
  }> = [
    {
      rootName: "user",
      spec: { paths: ["alice"] },
      expectedExamplesBlock: "  user '--' alice\n",
    },
    {
      rootName: "user",
      spec: { paths: [""] },
      expectedExamplesBlock: "  user '--' ''\n",
    },
    {
      rootName: "user",
      spec: { paths: ["--"] },
      expectedExamplesBlock: "  user '--' '--'\n",
    },
    {
      rootName: "user",
      spec: { paths: ["--%"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    user '--' '--%'\n  PowerShell 7.6 · user · JSON\n    [\"--\",\"--%\"]\n",
    },
    {
      rootName: "user",
      spec: { paths: ["~"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    user '--' '~'\n  PowerShell 7.6 · user · JSON\n    [\"--\",\"~\"]\n",
    },
    {
      rootName: "user",
      spec: { paths: ["~/docs"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    user '--' '~/docs'\n  PowerShell 7.6 · user · JSON\n    [\"--\",\"~/docs\"]\n",
    },
    {
      rootName: "user",
      spec: { paths: ["~\\docs"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    user '--' '~\\docs'\n  PowerShell 7.6 · user · JSON\n    [\"--\",\"~\\\\docs\"]\n",
    },
    {
      rootName: "user",
      spec: { tags: ["a", "", "b"], paths: ["first", ""] },
      expectedExamplesBlock:
        "  user '--tag=a' '--tag=' '--tag=b' '--' first ''\n",
    },
    {
      rootName: "user",
      spec: { paths: ["'", "''", "O'Ada", "O’Ada", "‘’‚‛"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    user '--' ''\\''' ''\\'''\\''' 'O'\\''Ada' 'O’Ada' '‘’‚‛'\n  PowerShell 7.6\n    user '--' '''' '''''' 'O''Ada' 'O'’Ada' ''‘'’'‚'‛'\n",
    },
    {
      rootName: "user",
      spec: {
        paths: ['say "hi"', "C:\\dir\\", "\\\\server\\share\\", 'a\\"'],
      },
      expectedExamplesBlock:
        "  user '--' 'say \"hi\"' 'C:\\dir\\' '\\\\server\\share\\' 'a\\\"'\n",
    },
    {
      rootName: "user",
      spec: { paths: ["中文", "👩‍💻", "👨‍👩‍👧‍👦", "❤️"] },
      expectedExamplesBlock: "  user '--' '中文' '👩‍💻' '👨‍👩‍👧‍👦' '❤️'\n",
    },
    {
      rootName: "user",
      spec: { paths: ["$HOME", "$(id)", "`id`", "*.ts", "[0-9]", "!1"] },
      expectedExamplesBlock:
        "  user '--' '$HOME' '$(id)' '`id`' '*.ts' '[0-9]' '!1'\n",
    },
    {
      rootName: "user",
      spec: { paths: ["-leading", "--help", "-", "0x10", "1e3"] },
      expectedExamplesBlock:
        "  user '--' '-leading' '--help' '-' '0x10' '1e3'\n",
    },
    {
      rootName: "user",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock: '  user · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: "user",
      spec: {
        paths: ["esc\x1b[31m", "csi\x9b31m", "lsep\u2028", "psep\u2029"],
      },
      expectedExamplesBlock:
        '  user · JSON\n    ["--","esc\\u001b[31m","csi\\u009b31m","lsep\\u2028","psep\\u2029"]\n',
    },
    {
      rootName: "node ./cli.js",
      spec: { paths: ["alice"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    'node ./cli.js' '--' alice\n  PowerShell 7.6\n    & 'node ./cli.js' '--' alice\n",
    },
    {
      rootName: "repeat",
      spec: { paths: ["O'Ada"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    'repeat' '--' 'O'\\''Ada'\n  PowerShell 7.6\n    & 'repeat' '--' 'O''Ada'\n",
    },
    {
      rootName: "O’Tool",
      spec: {},
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    'O’Tool'\n  PowerShell 7.6\n    & 'O'’Tool'\n",
    },
    {
      rootName: "foo*bar",
      spec: { paths: ["alice"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    'foo*bar' '--' alice\n  PowerShell 7.6 · foo*bar · JSON\n    [\"--\",\"alice\"]\n",
    },
    {
      rootName: "~cli",
      spec: { paths: ["alice"] },
      expectedExamplesBlock:
        "  sh, Bash, Zsh\n    '~cli' '--' alice\n  PowerShell 7.6 · ~cli · JSON\n    [\"--\",\"alice\"]\n",
    },
    {
      rootName: "a · b",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock: '  "a · b" · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: "a ·",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock: '  "a ·" · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: "· b",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock: '  "· b" · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: " spaced ",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock: '  " spaced " · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: 'say "hi"',
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock:
        '  "say \\"hi\\"" · JSON\n    ["--","line\\nbreak"]\n',
    },
    {
      rootName: "C:\\bin\\cli",
      spec: { paths: ["line\nbreak"] },
      expectedExamplesBlock:
        '  "C:\\\\bin\\\\cli" · JSON\n    ["--","line\\nbreak"]\n',
    },
  ];

  const verifyGeneratedCase = async (
    rootName: string,
    spec: RootCliExampleSpec,
  ): Promise<string> => {
    const { help, argvs } = await projectRootCliExamplesHelp({
      rootName,
      examples: [spec],
      examplesHeading: "Examples",
    });
    verifyRenderedExamplesInvariants(help, rootName, argvs);
    return help;
  };

  for (const [index, namedCase] of namedLiteralCases.entries()) {
    const help = await verifyGeneratedCase(namedCase.rootName, namedCase.spec);
    assert.ok(
      help.endsWith(`Examples\n${namedCase.expectedExamplesBlock}`),
      `namedLiteralCases[${index}] mismatch:\nExpected suffix:\n${namedCase.expectedExamplesBlock}\nActual help:\n${help}`,
    );
  }

  for (let iteration = 0; iteration < 300; iteration += 1) {
    const rootName = pick(rootNames);
    const outputMode =
      nextRandom() < 0.4 ? pick(["structured", "text"] as const) : undefined;
    const optionCount = Math.floor(nextRandom() * 3);
    const rawTags: string[] = [];
    for (let opt = 0; opt < optionCount; opt += 1) {
      rawTags.push(pick(specialValues));
    }
    const tags = toNonEmptyTuple(rawTags);
    const rawPaths: string[] = [];
    if (nextRandom() < 0.7) {
      const posCount = 1 + Math.floor(nextRandom() * 4);
      for (let pos = 0; pos < posCount; pos += 1) {
        rawPaths.push(pick(specialValues));
      }
    }
    const paths = toNonEmptyTuple(rawPaths);
    const spec: RootCliExampleSpec = {
      ...(tags === undefined ? {} : { tags }),
      ...(paths === undefined ? {} : { paths }),
      ...(outputMode === undefined ? {} : { outputMode }),
    };
    try {
      await verifyGeneratedCase(rootName, spec);
    } catch (error) {
      const minimalSpec = await shrinkFailingExampleSpec(
        rootName,
        spec,
        async (candidateRoot, candidateSpec) => {
          await verifyGeneratedCase(candidateRoot, candidateSpec);
        },
      );
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failure in generated[${iteration}] (seed=0x${seed.toString(16)}), minimal root=${JSON.stringify(rootName)}, minimal spec=${JSON.stringify(minimalSpec)}: ${message}`,
        { cause: error },
      );
    }
  }
});
