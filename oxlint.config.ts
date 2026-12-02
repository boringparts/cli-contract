import lintConfiguration from "@cli-contract/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      // Compile-time assertions reference typed values without executing them.
      files: [
        "scripts/fixtures/typescript-consumer-matrix/**/*.ts",
        "packages/lib/test/**/*.ts",
      ],
      rules: { "typescript/no-meaningless-void-operator": "off" },
    },
  ],
});
