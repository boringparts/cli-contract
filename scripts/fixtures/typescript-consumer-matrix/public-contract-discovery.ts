import {
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  queryCliContract,
  schemaCapability,
  text,
  type ContractQueryFailureReason,
  type ContractQueryResult,
  type ContractSummaryQuery,
} from "@boringparts/cli-contract";
import { z } from "zod";

const define = defineCli<Readonly<{ readonly directory: string }>>();
const input = z.object({ id: z.string() });
const contract = define({
  root: "inspect",
  help: helpCapability(),
  schema: schemaCapability({ description: text.line("Query contract.") }),
  usageFailureExitCode: 64,
  commands: {
    inspect: {
      kind: "rootCommand",
      name: "inspect",
      description: "Query object.",
      fields: { id: { kind: "positional", description: "Object identifier." } },
      input,
      examples: [{ input: { id: "alice" } }],
      outputs({ atomic }) {
        const operation = atomic({
          success: { kind: "completion" },
          failures: {},
          handler: ({ dependencies, outcome }) => {
            const directory: string = dependencies.directory;
            void directory;
            return outcome.completion();
          },
        });
        return {
          default: "json",
          modes: {
            json: operation.structured({ description: "Structured object." }),
          },
        };
      },
    },
  },
});

const summary: ContractQueryResult = queryCliContract(contract, { path: [] });
if (summary.kind === "summary") {
  const publicSummary: ContractSummaryQuery = summary;
  const schemaVersion: "7" = publicSummary.schemaVersion;
  const nextArgv: readonly string[] = publicSummary.next[0]!.argv;
  const exampleArgv: readonly string[] = publicSummary.examples[0]!.argv;
  const exampleOutputMode: string | undefined =
    publicSummary.examples[0]!.outputMode;
  const defaultMode: string = publicSummary.outputs.default;
  void schemaVersion;
  void nextArgv;
  void exampleArgv;
  void exampleOutputMode;
  void defaultMode;

  // @ts-expect-error Discovery schemaVersion is now "7", not "6".
  const legacySchemaVersion: "6" = publicSummary.schemaVersion;
  // @ts-expect-error Discovery examples no longer expose the removed shell field.
  const legacyExampleShell: unknown = publicSummary.examples[0]!.shell;
  // @ts-expect-error A directory's children do not belong to the command summary.
  const invalidChildren: unknown = publicSummary.children;
  void legacySchemaVersion;
  void legacyExampleShell;
  void invalidChildren;
}

const success = queryCliContract(contract, {
  path: [],
  target: "success:json",
});
if (success.kind === "success") {
  const schemaVersion: "7" = success.schemaVersion;
  const mode: string = success.mode;
  void schemaVersion;
  void mode;
}

const failure = queryCliContract(contract, { path: ["missing"] });
if (failure.kind === "queryFailure") {
  const reason: ContractQueryFailureReason = failure.reason;
  void reason;
}

const schemaInvocation = parseCliInvocation(contract, [
  "--schema=success:json",
]);
if (schemaInvocation.kind === "schema") {
  void executeCli(contract, {
    invocation: schemaInvocation,
    write: () => undefined,
  });
}

const applicationInvocation = parseCliInvocation(contract, ["alice"]);
if (applicationInvocation.kind === "parsed") {
  // @ts-expect-error Application execution still requires real consumer dependencies.
  void executeCli(contract, {
    invocation: applicationInvocation,
    write: () => undefined,
  });
  void executeCli(contract, {
    invocation: applicationInvocation,
    dependencies: { directory: "people" },
    write: () => undefined,
  });
}
