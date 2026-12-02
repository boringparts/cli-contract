import { defineRule } from "@boringparts/verule";

import { checkHostEffect } from "../cli-effects.ts";

const message = "Return a CLI outcome and let the host set process.exitCode.";

export const cliNoProcessExit = defineRule({
  id: "cli-no-process-exit",
  description: message,
  run: (ctx) => checkHostEffect(ctx, "exit", message),
});
