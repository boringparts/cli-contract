import { defineConfig } from "@boringparts/verule";

import { cliNoGlobalOutput } from "./rules/cli-no-global-output.ts";
import { cliNoProcessExit } from "./rules/cli-no-process-exit.ts";
import { invocationContractIdentity } from "./rules/invocation-contract-identity.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";

export default defineConfig({
  projects: [
    "tsconfig.json",
    "packages/tooling-config/tsconfig.json",
    "packages/lib/tsconfig.json",
    "packages/example/tsconfig.json",
  ],
  rules: [
    packageFsBoundary,
    cliNoGlobalOutput,
    cliNoProcessExit,
    invocationContractIdentity,
  ],
});
