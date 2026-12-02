import {
  type DiagnosticLocation,
  type RuleContext,
  type SyntaxRef,
  syntaxLocationOf,
} from "@boringparts/verule";

import {
  cliApiDeclarations,
  contains,
  containers,
  isConstBinding,
} from "./cli-api.ts";

/** Resolve an options object only while each alias hands it directly to its
 * next use. Another use may mutate a property or expose it to a writer. */
async function objectLiteral(
  ctx: RuleContext,
  value: SyntaxRef,
  seen = new Set<string>(),
): Promise<SyntaxRef | undefined> {
  if (seen.has(value.handleId)) return;
  seen.add(value.handleId);
  const [node] = await ctx.syntaxOf([value], {
    select: { kind: true, text: true, expression: true },
  });
  if (node?.kind === "ObjectLiteralExpression") return value;
  if (
    node?.expression &&
    ["ParenthesizedExpression", "AsExpression", "SatisfiesExpression"].includes(
      node.kind ?? "",
    )
  )
    return objectLiteral(ctx, node.expression, seen);
  if (node?.kind !== "Identifier" || !node.text) return;
  const [decl] = await ctx.resolveDeclarations([value], {
    select: { kind: true, location: true, syntax: true },
  });
  if (decl?.kind !== "VariableDeclaration" || !decl.location || !decl.syntax)
    return;
  const enclosing = await containers(ctx, decl.location);
  if (
    !isConstBinding(enclosing) ||
    enclosing.some(
      (n) => n.kind === "VariableStatement" && /^export\b/u.test(n.text),
    )
  )
    return;
  const [binding] = await ctx.syntaxOf([decl.syntax], {
    select: { name: true, initializer: true },
  });
  if (!binding?.initializer || !binding.name) return;
  const scope = enclosing.find((n) => n.kind === "Block");
  const uses = await ctx.findSyntax({
    ...(scope ? { range: scope.location } : { files: [decl.location.file] }),
    kinds: ["Identifier"],
    textIncludes: [node.text],
  });
  if (
    uses.some(
      (n) =>
        n.text === node.text &&
        n.ref.handleId !== binding.name?.handleId &&
        n.ref.handleId !== value.handleId,
    )
  )
    return;
  return objectLiteral(ctx, binding.initializer, seen);
}

async function propertyValues(
  ctx: RuleContext,
  value: SyntaxRef,
  names?: readonly string[],
): Promise<SyntaxRef[]> {
  const literal = await objectLiteral(ctx, value);
  if (!literal) return [];
  const [object] = await ctx.syntaxOf([literal], {
    select: { location: true },
  });
  if (!object?.location) return [];
  const nodes = await ctx.findSyntax({ range: object.location });
  // A spread or computed key may replace any preceding callback. Keep only
  // explicit properties after the last such write and expose the uncertain part.
  let memberEnd = -1;
  let uncertainEnd = -1;
  for (const node of [...nodes].sort(
    (a, b) =>
      a.location.start - b.location.start || b.location.end - a.location.end,
  )) {
    if (
      node.ref.handleId === literal.handleId ||
      node.location.start < memberEnd
    )
      continue;
    memberEnd = node.location.end;
    const [key] = node.name
      ? await ctx.syntaxOf([node.name], { select: { kind: true } })
      : [];
    if (
      node.kind === "SpreadAssignment" ||
      key?.kind === "ComputedPropertyName"
    ) {
      uncertainEnd = memberEnd;
      recordUnresolved(ctx, node.ref, node.location);
    }
  }
  const [type] = await ctx.typeAt([literal]);
  if (!type) return [];
  const [shape] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  const fields = (shape?.properties ?? []).flatMap((f) =>
    f.declaration && (!names || names.includes(f.name)) ? [f.declaration] : [],
  );
  const members = await ctx.syntaxOf(fields, {
    select: { kind: true, name: true, initializer: true, location: true },
  });
  return members.flatMap((member) => {
    if (
      !member.location ||
      !object.location ||
      !contains(object.location, member.location) ||
      member.location.start < uncertainEnd
    )
      return [];

    const source =
      member.kind === "MethodDeclaration"
        ? member.syntax
        : (member.initializer ??
          (member.kind === "ShorthandPropertyAssignment" ? member.name : null));
    return source ? [source] : [];
  });
}

async function functionAt(
  ctx: RuleContext,
  source: SyntaxRef,
  seen = new Set<string>(),
): Promise<SyntaxRef | undefined> {
  if (seen.has(source.handleId)) return undefined;
  seen.add(source.handleId);
  const [node] = await ctx.syntaxOf([source], {
    select: {
      body: true,
      initializer: true,
      kind: true,
      location: true,
      name: true,
      expression: true,
    },
  });
  if (node?.body) return source;
  if (node?.initializer) {
    if (
      node.kind === "VariableDeclaration" &&
      (!node.location || !isConstBinding(await containers(ctx, node.location)))
    )
      return;
    return functionAt(ctx, node.initializer, seen);
  }
  if (
    node?.kind === "PropertyAccessExpression" &&
    node.expression &&
    node.name
  ) {
    const [name] = await ctx.syntaxOf([node.name], { select: { text: true } });
    if (!name?.text) return;
    const [receiver] = await ctx.resolveDeclarations([node.expression], {
      select: { syntax: true },
    });
    const [declaration] = receiver?.syntax
      ? await ctx.syntaxOf([receiver.syntax], { select: { kind: true } })
      : [];
    if (declaration?.kind !== "SourceFile") {
      const [member] = await propertyValues(ctx, node.expression, [name.text]);
      return member ? functionAt(ctx, member, seen) : undefined;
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
  const files = new Set(
    (await cliApiDeclarations(ctx, ["defineCli"])).map((d) => d.location?.file),
  );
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
