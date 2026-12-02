import {
  defineCli,
  helpCapability,
  type ContractSchema,
  type OutputExecutionFactory,
} from "@boringparts/cli-contract";
import { z } from "zod";

const define = defineCli();
const countInput = z.object({ count: z.number() });
const requiredEitherInput = z.union([
  z.object({ count: z.number() }),
  z.object({ name: z.string() }),
]);

function completionOutputs<
  Command extends string,
  InputSchema extends ContractSchema,
>({ atomic }: OutputExecutionFactory<Command, undefined, InputSchema>) {
  const operation = atomic({
    success: { kind: "completion" },
    failures: {},
    handler: ({ outcome }) => outcome.completion(),
  });
  return {
    modes: {
      structured: operation.structured({ description: "Structured output" }),
    },
  };
}

define.command("missingRawField")({
  kind: "command",
  parent: "workspace",
  name: "missing-raw-field",
  description: "Missing raw field",
  input: countInput,
  outputs: (factory) => completionOutputs(factory),
});

define.command("missingUnionRawField")({
  kind: "command",
  parent: "workspace",
  name: "missing-union-raw-field",
  description: "Union input with disjoint required fields",
  input: requiredEitherInput,
  outputs: (factory) => completionOutputs(factory),
});

const count = {
  kind: "valueOption",
  longOption: "--count",
  description: "Count",
} as const;
const extra = {
  kind: "flag",
  longOption: "--extra",
  description: "Extra",
} as const;
const pairInput = z.object({ count: z.string(), name: z.string() });

define({
  root: "emptyTable",
  help: helpCapability(),
  usageFailureExitCode: 64,
  commands: {
    emptyTable: {
      kind: "rootCommand",
      name: "empty-table",
      description: "Explicitly empty table",
      fields: {},
      input: countInput,
      outputs: (factory) => completionOutputs(factory),
    },
  },
});

define.command("partialTable")({
  kind: "command",
  parent: "workspace",
  name: "partial-table",
  description: "Missing one field",
  fields: { count },
  input: pairInput,
  outputs: (factory) => completionOutputs(factory),
});

define({
  root: "unexpectedField",
  help: helpCapability(),
  usageFailureExitCode: 64,
  commands: {
    unexpectedField: {
      kind: "rootCommand",
      name: "unexpected-field",
      description: "Unexpected field",
      fields: { count, extra },
      input: z.object({ count: z.string() }),
      outputs: (factory) => completionOutputs(factory),
    },
  },
});

define.command("mixedFields")({
  kind: "command",
  parent: "workspace",
  name: "mixed-fields",
  description: "Missing and unexpected fields",
  fields: { count, extra },
  input: pairInput,
  outputs: (factory) => completionOutputs(factory),
});

define.command("emptyUnionTable")({
  kind: "command",
  parent: "workspace",
  name: "empty-union-table",
  description: "Neither input branch accepts an empty field table",
  fields: {},
  input: requiredEitherInput,
  outputs: (factory) => completionOutputs(factory),
});

// A schema may hide its concrete input keys while retaining its runtime projection.
const broadInput: ContractSchema<object> = z.object({ count: z.string() });
define.command("broadInput")({
  kind: "command",
  parent: "workspace",
  name: "broad-input",
  description: "Fields checked against the runtime schema",
  fields: { count },
  input: broadInput,
  outputs: (factory) => completionOutputs(factory),
});

define.command("optionalUnion")({
  kind: "command",
  parent: "workspace",
  name: "optional-union",
  description: "One schema branch accepts an empty field table",
  fields: {},
  input: z.union([
    z.object({ count: z.string().optional() }),
    z.object({ name: z.string() }),
  ]),
  outputs: (factory) => completionOutputs(factory),
});
