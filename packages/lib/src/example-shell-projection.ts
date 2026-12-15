/** Fixed target shells supported by command example help projection. */
export const exampleTargetShells = [
  "sh",
  "Bash",
  "Zsh",
  "PowerShell 7.6",
] as const;

export type ExampleTargetShell = (typeof exampleTargetShells)[number];

export type ProjectedExampleTarget =
  | Readonly<{
      readonly shell: ExampleTargetShell;
      readonly kind: "command";
      readonly line: string;
    }>
  | Readonly<{
      readonly shell: ExampleTargetShell;
      readonly kind: "json";
      readonly headerRoot: string;
      readonly arrayLine: string;
    }>;

export type ProjectedExampleHelpEntry =
  | Readonly<{
      readonly kind: "line";
      readonly value: string;
    }>
  | Readonly<{
      readonly kind: "detail";
      readonly summary: string;
      readonly detail: string;
    }>;

const bareSafeIdentifierPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const powerShellCommandWildcardPattern = /[*?[\]]/;

// Union of POSIX sh, Bash, and Zsh command-position reserved words that must be quoted when invoked.
const posixReservedCommandWords = new Set([
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "end",
  "esac",
  "fi",
  "for",
  "foreach",
  "function",
  "if",
  "in",
  "nocorrect",
  "noglob",
  "repeat",
  "select",
  "then",
  "time",
  "until",
  "while",
]);

// Case-insensitive PowerShell 7.6 keywords that cannot start a command unquoted.
const powerShellCommandKeywords = new Set([
  "begin",
  "break",
  "catch",
  "class",
  "clean",
  "configuration",
  "continue",
  "data",
  "define",
  "do",
  "dynamicparam",
  "else",
  "elseif",
  "end",
  "enum",
  "exit",
  "filter",
  "finally",
  "for",
  "foreach",
  "from",
  "function",
  "hidden",
  "if",
  "in",
  "inlinescript",
  "parallel",
  "param",
  "process",
  "return",
  "sequence",
  "static",
  "switch",
  "throw",
  "trap",
  "try",
  "until",
  "using",
  "var",
  "while",
  "workflow",
]);

function containsUnsupportedShellCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    // Reject C0, DEL, C1 control characters, and Unicode line/paragraph separators while keeping ZWJ/VS16 for emoji.
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function serializeJsonSingleLine(value: unknown): string {
  const raw = JSON.stringify(value);
  let escaped = "";
  let lastIndex = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    // JSON.stringify preserves DEL, C1, U+2028, and U+2029 literally; escape them so JSON lines stay single-line and control-free.
    if ((code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      escaped += raw.slice(lastIndex, index);
      escaped += `\\u${code.toString(16).padStart(4, "0")}`;
      lastIndex = index + 1;
    }
  }
  return lastIndex === 0 ? raw : escaped + raw.slice(lastIndex);
}

function formatJsonHeaderRoot(rootName: string): string {
  if (
    rootName.length === 0 ||
    containsUnsupportedShellCharacter(rootName) ||
    rootName.trim() !== rootName ||
    rootName.includes('"') ||
    rootName.includes("\\") ||
    rootName.includes(" · ") ||
    rootName.startsWith("· ") ||
    rootName.endsWith(" ·") ||
    rootName === "·"
  ) {
    return serializeJsonSingleLine(rootName);
  }
  return rootName;
}

function isBareSafeCommandName(rootName: string): boolean {
  return (
    bareSafeIdentifierPattern.test(rootName) &&
    !posixReservedCommandWords.has(rootName) &&
    !powerShellCommandKeywords.has(rootName.toLowerCase())
  );
}

function isBareSafeArg(token: string): boolean {
  return bareSafeIdentifierPattern.test(token);
}

function quotePosixToken(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quotePowerShellToken(value: string): string {
  // PowerShell treats ASCII apostrophe and U+2018..U+201B equally as single-quote terminators.
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (ch) => `'${ch}`)}'`;
}

function formatPosixCommandToken(rootName: string): string {
  return isBareSafeCommandName(rootName) ? rootName : quotePosixToken(rootName);
}

function formatPowerShellCommandToken(rootName: string): string {
  // Leading quoted strings enter expression mode in PowerShell unless invoked with `&`.
  return isBareSafeCommandName(rootName)
    ? rootName
    : `& ${quotePowerShellToken(rootName)}`;
}

function formatPosixArgToken(token: string): string {
  return isBareSafeArg(token) ? token : quotePosixToken(token);
}

function formatPowerShellArgToken(token: string): string {
  return isBareSafeArg(token) ? token : quotePowerShellToken(token);
}

function isPowerShellUnsupportedRootName(rootName: string): boolean {
  return (
    rootName.startsWith("~") || powerShellCommandWildcardPattern.test(rootName)
  );
}

function isPowerShellUnsupportedArgument(token: string): boolean {
  // PowerShell NativeCommandParameterBinder intercepts "--%" by value and expands "~", "~/...", and "~\\..." forwarded via .ps1 $args.
  return (
    token === "--%" ||
    token === "~" ||
    token.startsWith("~/") ||
    token.startsWith("~\\")
  );
}

/**
 * Projects one command example across all four target shells deterministically
 * from `rootName` and `argv` alone, falling back to single-line JSON when a
 * target cannot reliably pass the command or arguments verbatim.
 */
export function projectCommandExampleTargets(
  rootName: string,
  argv: readonly string[],
): readonly ProjectedExampleTarget[] {
  const headerRoot = formatJsonHeaderRoot(rootName);
  if (
    containsUnsupportedShellCharacter(rootName) ||
    argv.some(containsUnsupportedShellCharacter)
  ) {
    const arrayLine = serializeJsonSingleLine(argv);
    return exampleTargetShells.map((shell) => ({
      shell,
      kind: "json" as const,
      headerRoot,
      arrayLine,
    }));
  }

  const posixLine = [
    formatPosixCommandToken(rootName),
    ...argv.map(formatPosixArgToken),
  ].join(" ");

  const powerShellTarget: ProjectedExampleTarget =
    isPowerShellUnsupportedRootName(rootName) ||
    argv.some(isPowerShellUnsupportedArgument)
      ? {
          shell: "PowerShell 7.6",
          kind: "json",
          headerRoot,
          arrayLine: serializeJsonSingleLine(argv),
        }
      : {
          shell: "PowerShell 7.6",
          kind: "command",
          line: [
            formatPowerShellCommandToken(rootName),
            ...argv.map(formatPowerShellArgToken),
          ].join(" "),
        };

  return [
    { shell: "sh", kind: "command", line: posixLine },
    { shell: "Bash", kind: "command", line: posixLine },
    { shell: "Zsh", kind: "command", line: posixLine },
    powerShellTarget,
  ];
}

type ProjectionGroup =
  | {
      readonly kind: "command";
      readonly line: string;
      readonly shells: ExampleTargetShell[];
    }
  | {
      readonly kind: "json";
      readonly headerRoot: string;
      readonly arrayLine: string;
      readonly shells: ExampleTargetShell[];
    };

/**
 * Groups identical target projections for display in help output, omitting shell
 * labels when all targets produce the same line or JSON fallback.
 */
export function projectCommandExampleHelpEntries(
  rootName: string,
  argv: readonly string[],
): readonly ProjectedExampleHelpEntry[] {
  const targets = projectCommandExampleTargets(rootName, argv);
  const groups: ProjectionGroup[] = [];
  const groupByKey = new Map<string, ProjectionGroup>();

  for (const target of targets) {
    const key =
      target.kind === "command"
        ? `command:${target.line}`
        : `json:${target.headerRoot}\0${target.arrayLine}`;
    const existing = groupByKey.get(key);
    if (existing !== undefined) {
      existing.shells.push(target.shell);
      continue;
    }
    const created: ProjectionGroup =
      target.kind === "command"
        ? { kind: "command", line: target.line, shells: [target.shell] }
        : {
            kind: "json",
            headerRoot: target.headerRoot,
            arrayLine: target.arrayLine,
            shells: [target.shell],
          };
    groupByKey.set(key, created);
    groups.push(created);
  }

  if (groups.length === 1) {
    const soleGroup = groups[0];
    if (soleGroup === undefined) return [];
    return soleGroup.kind === "command"
      ? [{ kind: "line", value: soleGroup.line }]
      : [
          {
            kind: "detail",
            summary: `${soleGroup.headerRoot} · JSON`,
            detail: soleGroup.arrayLine,
          },
        ];
  }

  return groups.map((group) =>
    group.kind === "command"
      ? {
          kind: "detail" as const,
          summary: group.shells.join(", "),
          detail: group.line,
        }
      : {
          kind: "detail" as const,
          summary: `${group.shells.join(", ")} · ${group.headerRoot} · JSON`,
          detail: group.arrayLine,
        },
  );
}
