import type { DiagnosticLocation, RuleContext } from "@boringparts/verule";

/** Resolve public API declarations through the entry TypeScript selected for this project. */
export async function cliApiDeclarations(ctx: RuleContext, names: string[]) {
  const entries = new Set<string>();
  for (const dep of await ctx.moduleDependencies({
    kinds: ["import", "export"],
  })) {
    if (dep.specifier !== "@boringparts/cli-contract") continue;
    const file =
      dep.declarationFile ??
      (dep.status === "resolved" ? dep.targetFile : null);
    if (file) entries.add(file);
  }
  if (!entries.size) return [];
  const exports = await ctx.findSyntax({
    files: [...entries],
    kinds: ["ExportSpecifier", "FunctionDeclaration"],
    textIncludes: names,
  });
  return (
    await ctx.resolveDeclarations(
      exports.map((node) => node.ref),
      {
        select: { name: true, location: true },
      },
    )
  ).filter((d) => d.name && names.includes(d.name));
}

export const contains = (
  outer: DiagnosticLocation,
  inner: DiagnosticLocation,
) =>
  outer.file === inner.file &&
  outer.start <= inner.start &&
  inner.end <= outer.end;

/** Innermost enclosing syntax first, including kinds unavailable as query filters. */
export async function containers(ctx: RuleContext, at: DiagnosticLocation) {
  const nodes = await ctx.findSyntax({
    range: {
      file: at.file,
      start: at.start,
      end: at.start + 1,
      match: "intersects",
    },
  });
  return nodes
    .filter((n) => contains(n.location, at))
    .sort(
      (a, b) =>
        a.location.end - a.location.start - (b.location.end - b.location.start),
    );
}

/** Verule exposes the declaration list as syntax but does not project const/let flags. */
export function isConstBinding(
  enclosing: Awaited<ReturnType<typeof containers>>,
) {
  return /^const\b/u.test(
    enclosing.find((n) => n.kind === "VariableDeclarationList")?.text ?? "",
  );
}
