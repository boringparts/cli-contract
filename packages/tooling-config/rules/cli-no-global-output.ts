import { defineRule } from "@boringparts/verule";

import { checkHostEffect } from "../cli-effects.ts";

const message = "Route command output through the injected CLI output.";

export const cliNoGlobalOutput = defineRule({
  id: "cli-no-global-output",
  description: message,
  run: (ctx) => checkHostEffect(ctx, "output", message),
});
