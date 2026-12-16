# @boringparts/cli-contract

## 0.8.0

### Minor Changes

- Bump `CliManifest`, `HierarchyCliManifest`, and contract discovery documents from `schemaVersion: "6"` to `"7"`, and remove the POSIX-only `shell` field from `CommandExampleManifest` (keeping `argv` and optional `outputMode`). Structured result and usage failure envelopes remain on `schemaVersion: "3"`.

  Project help command examples directly from the root command name and `argv` across `sh`, `Bash`, `Zsh`, and `PowerShell 7.6`. Collapse identical commands into one line, group shell-specific quoting when shells differ, and fall back to a single-line JSON argument array (`<root> · JSON` or `<shells> · <root> · JSON`) for affected targets when newlines, control characters, or shell-unsafe tokens cannot be copied literally.

  Support Linux, macOS, and native Windows equally on Node.js `>=24.0.0`, including cross-platform workspace gates, artifact verification without a Changesets publish plan, installed `bin` command execution with real-shell argument round-trip checks, and three-platform CI verification of the same candidate tarball before publishing.

## 0.7.2

### Patch Changes

- Report unknown own properties in execution declarations, presenter options, and records returned by `outputs`, including symbol keys and non-enumerable properties. Validation leaves unknown getters untouched and reports invalid output modes alongside unknown properties in the same record.

  Use Node 26.14.0 and pnpm 12.25.1 for workspace development, CI, and releases. Verify the packed CLI on Node 24.0.0 and 26.14.0 and check its declarations with TypeScript 6 and 7. Align Turbo, Oxfmt, Oxlint, and Changesets with scaffold, run type-aware lint with tsrs, and enforce a 24-hour minimum age for dependencies except `@boringparts/*`, `tssae`, and `@tssae/*`.

  Clean each package's `dist` directory before building. After uploading the verified tarball, wait up to 20 minutes for npm to expose the exact version and serve its tarball before creating the GitHub Release.

  Run four Verule rules during light checks. They detect cross-package file access, direct global output or process termination from registered CLI handlers and text presenters, and invocations parsed and executed with different contract instances.

## 0.7.1

### Patch Changes

- Show `schemaFieldSetMismatch`, the command name, and the missing field in the top-level TypeScript 7 editor diagnostic when a command omits a required raw input field. This applies to both NodeNext and Bundler module resolution.

## 0.7.0

### Minor Changes

- Consolidate the public distribution into `@boringparts/cli-contract`, moving consumer testing helpers to the `@boringparts/cli-contract/testing` subpath (replacing `@ykdz/cli-contract` and `@ykdz/cli-contract-testing`), with `sideEffects: false` and package-relative module imports.

- Pass the contract as the first argument to `runCliScenario(cli, scenario)`. Entries from `defineCommandScenarios` and `defineFailureScenarios` can be passed directly as the second argument. Hard-rename `CliScenarioCapture` to `CliObservation`.

- Upgrade help fact wording templates and diagnostic alignment for single-package publishing under `boringparts/cli-contract`.

- Text presenters receive the same validated command input as the handler. Data, failure and record presenters take `(payload, { input })`. Completion and stream-success presenters take `({ input })`. The runtime always supplies the context. If a formatter previously used that argument position for an optional parameter, register a wrapper such as `(payload) => format(payload)` to keep its default. Pass the context explicitly when calling a typed presenter directly.

  Presenter types now take the validated input type, for example `AtomicTextPresenter<Report, Input>`. Generic wrappers using `AtomicTextOptions` or `StreamTextOptions` take the command input schema as their second type argument.

  Use `queryCliContract(cli, { path, target })` for discovery and `new CliWriteError({ destination, cause })` to construct a write error.

## 0.6.0

### Minor Changes

- Share command execution declarations across output modes while keeping presenters mode-specific. Use the command's `outputs` callback to declare executions and attach structured or text presenters.

  Reduce production installation size by removing the public declaration's dependency on Node types. Buffer ordered Node stream writes within backpressure limits, and reduce repeated work during contract definition while preserving the serialized manifest structure.

## 0.5.0

### Minor Changes

- d1d862f: 为命令提供独立的输出方式、契约发现与可验证的调用示例，并将契约清单升级到 5、结构化线协议升级到 3。最低运行环境升至 Node 26。
