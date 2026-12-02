import {
  type DiagnosticLocation,
  type RuleContext,
  type SyntaxRef,
  syntaxLocationOf,
} from "@boringparts/verule";

// Follow the public re-export in the entry TypeScript actually resolved, including .d.ts consumers.
async function contractFiles(ctx: RuleContext) {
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
  if (!entries.size) return entries;
  const exports = await ctx.findSyntax({
    files: [...entries],
    kinds: ["ExportSpecifier", "FunctionDeclaration"],
    textIncludes: ["defineCli"],
  });
  const declarations = await ctx.resolveDeclarations(
    exports.map((node) => node.ref),
    { select: { name: true, location: true } },
  );
  return new Set(
    declarations.flatMap((d) =>
      d.name === "defineCli" && d.location ? [d.location.file] : [],
    ),
  );
}

async function propertyValues(
  ctx: RuleContext,
  value: SyntaxRef,
  names?: readonly string[],
  visited = new Set<string>(),
): Promise<SyntaxRef[]> {
  if (visited.has(value.handleId)) return [];
  const seen = new Set(visited).add(value.handleId);
  const [type] = await ctx.typeAt([value]);
  if (!type) return [];
  const [shape] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  const fields = (shape?.properties ?? []).flatMap((f) =>
    f.declaration && (!names || names.includes(f.name)) ? [f.declaration] : [],
  );
  const members = await ctx.syntaxOf(fields, {
    select: { kind: true, name: true, initializer: true },
  });
  const values: SyntaxRef[] = [];
  for (const member of members) {
    const source =
      member.kind === "MethodDeclaration"
        ? member.syntax
        : (member.initializer ??
          (member.kind === "ShorthandPropertyAssignment" ? member.name : null));
    if (source) values.push(source);
    else if (member.kind === "PropertySignature" && member.name) {
      const [field] = await ctx.syntaxOf([member.name], {
        select: { text: true },
      });
      if (!field?.text) continue;
      const [origins] = await ctx.resolveInstances([value]);
      if (origins?.status !== "proved") continue;
      for (const { originSyntax } of origins.instances) {
        if (originSyntax)
          values.push(
            ...(await propertyValues(ctx, originSyntax, [field.text], seen)),
          );
      }
    }
  }
  return values;
}

async function functionAt(
  ctx: RuleContext,
  source: SyntaxRef,
  seen = new Set<string>(),
): Promise<SyntaxRef | undefined> {
  if (seen.has(source.handleId)) return undefined;
  seen.add(source.handleId);
  const [node] = await ctx.syntaxOf([source], {
    select: { body: true, initializer: true, kind: true },
  });
  if (node?.body) return source;
  if (node?.initializer) return functionAt(ctx, node.initializer, seen);
  if (node?.kind === "PropertyAccessExpression") {
    const [instance] = await ctx.resolveInstances([source]);
    if (instance?.status === "proved" && instance.instances.length === 1) {
      const origin = instance.instances[0]?.originSyntax;
      if (origin && !seen.has(origin.handleId))
        return functionAt(ctx, origin, seen);
    }
  }
  const [declaration] = await ctx.resolveDeclarations([source], {
    select: { syntax: true },
  });
  return declaration?.syntax
    ? functionAt(ctx, declaration.syntax, seen)
    : undefined;
}

type Registration = { callback: SyntaxRef; at: DiagnosticLocation };

/** Find handlers and text presenters passed to a signature owned by the public CLI contract. */
export async function registeredCallbacks(
  ctx: RuleContext,
): Promise<Registration[]> {
  const files = await contractFiles(ctx);
  if (!files.size) return [];
  const nodes = await ctx.findSyntax({ kinds: ["CallExpression"] });
  const calls = await ctx.resolveCalls(
    nodes.map((n) => n.ref),
    { select: { signature: true, arguments: true, location: true } },
  );
  const signatures = [
    ...new Map(
      calls.flatMap((c) =>
        c.signature ? [[c.signature.handleId, c.signature] as const] : [],
      ),
    ).values(),
  ];
  const declared = (
    await ctx.projectSignatures(signatures, {
      select: { location: true, declaration: true },
    })
  ).flatMap((s) =>
    s.location && files.has(s.location.file) && s.declaration
      ? [{ signature: s.signature, declaration: s.declaration }]
      : [],
  );
  const declarations = await ctx.resolveDeclarations(
    declared.map((s) => s.declaration),
    { select: { kind: true, containerName: true, name: true } },
  );
  const roles = new Map(
    declared.map((s, i) => [s.signature.handleId, declarations[i]]),
  );
  const registrations: Registration[] = [];
  for (const call of calls) {
    const role = call.signature && roles.get(call.signature.handleId);
    const arg = call.arguments[0];
    if (!role || !arg) continue;
    const isFactory =
      role.kind === "CallSignature" &&
      (role.containerName === "AtomicExecutionFactory" ||
        role.containerName === "StreamExecutionFactory");
    const isText =
      role.kind === "MethodSignature" &&
      role.name === "text" &&
      (role.containerName === "AtomicExecution" ||
        role.containerName === "StreamExecution");
    if (!isFactory && !isText) continue;
    const candidates = await propertyValues(
      ctx,
      arg,
      isFactory ? ["handler"] : ["success", "terminal", "records", "failures"],
    );
    if (!candidates.length) recordUnresolved(ctx, arg, call.location);
    for (const candidate of candidates) {
      const callback = await functionAt(ctx, candidate);
      if (callback) {
        registrations.push({ callback, at: call.location });
        continue;
      }
      // Data, failure and stream record presenters each have a variant table.
      const variants = isText ? await propertyValues(ctx, candidate) : [];
      for (const variant of variants) {
        const fn = await functionAt(ctx, variant);
        if (fn) registrations.push({ callback: fn, at: call.location });
        else recordUnresolved(ctx, variant, call.location);
      }
      if (!variants.length) {
        const [literal] = await ctx.syntaxOf([candidate], {
          select: { kind: true },
        });
        if (!isText || literal?.kind !== "ObjectLiteralExpression")
          recordUnresolved(ctx, candidate, call.location);
      }
    }
  }
  return registrations;
}

function recordUnresolved(
  ctx: RuleContext,
  callback: SyntaxRef,
  registration: DiagnosticLocation,
) {
  ctx.recordGaps([
    {
      kind: "unresolved-cli-callback",
      at: syntaxLocationOf(callback) ?? registration,
      message: "The registered callback could not be resolved.",
    },
  ]);
}
