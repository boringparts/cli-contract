import type {
  CallTargetInfo,
  DeclarationRef,
  DiagnosticLocation,
  Evidence,
  RuleContext,
  SyntaxRef,
} from "@boringparts/verule";

export const source = (at: DiagnosticLocation, message: string): Evidence => ({
  kind: "source",
  at,
  message,
});
const contains = (outer: DiagnosticLocation, inner: DiagnosticLocation) =>
  outer.file === inner.file &&
  outer.start <= inner.start &&
  inner.end <= outer.end;

const functions = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunction",
  "MethodDeclaration",
  "Constructor",
]);
const entries = ["packages/lib/src/index.ts", "packages/lib/dist/index.d.ts"];
const apiNames = new Set(["defineCli", "parseCliInvocation", "executeCli"]);

type Binding = { actual: Value; scope: DiagnosticLocation };
export type Value = {
  ref: SyntaxRef;
  arguments?: ReadonlyMap<string, Binding>;
};
type Trace<T> = {
  value: T | undefined;
  stoppedAt: Value;
  anchors: Set<string>;
  evidence: Evidence[];
};

/** Bind public symbols once per TS project. In a consumer the package's declarations
 * may be outside the configured file list, so use its actual import bindings too. */
export async function identityFlow(ctx: RuleContext) {
  const roles = new Map<string, string>();
  const dependencies = await ctx.moduleDependencies();
  const bindings = dependencies
    .filter((d) => d.specifier === "@boringparts/cli-contract")
    .flatMap((d) => d.bindings)
    .filter(
      (b) => !b.isTypeOnly && b.importedName && apiNames.has(b.importedName),
    );
  const exported = await ctx.findSyntax({
    kinds: ["ExportSpecifier"],
    files: entries.filter((f) => ctx.project.sourceFiles.includes(f)),
  });
  const symbols = [
    ...bindings.map((b) => ({ ref: b.syntax, name: b.importedName })),
    ...exported
      .filter((n) => apiNames.has(n.text))
      .map((n) => ({ ref: n.ref, name: n.text })),
  ];
  const declarations = await ctx.resolveDeclarations(symbols.map((s) => s.ref));
  for (const [i, symbol] of symbols.entries()) {
    const declaration = declarations[i]?.declaration;
    if (declaration && symbol.name)
      roles.set(declaration.handleId, symbol.name);
  }

  const nodes = [...roles.values()].includes("executeCli")
    ? await ctx.findSyntax({ kinds: ["CallExpression"] })
    : [];
  const resolved = await ctx.resolveCalls(
    nodes.map((n) => n.ref),
    {
      select: { calleeDeclaration: true, signature: true },
    },
  );
  const calls = new Map(
    nodes.map((node, i) => {
      const row = resolved[i];
      const role =
        row?.calleeDeclaration && roles.get(row.calleeDeclaration.handleId);
      return [
        node.ref.handleId,
        { node, call: row?.call, signature: row?.signature, role },
      ];
    }),
  );
  function callOf(ref: SyntaxRef) {
    return calls.get(ref.handleId);
  }
  async function syntax(ref: SyntaxRef | DeclarationRef) {
    const [node] = await ctx.syntaxOf([ref], {
      select: {
        kind: true,
        expression: true,
        initializer: true,
        location: true,
        body: true,
        name: true,
      },
    });
    return node;
  }
  async function declaration(ref: SyntaxRef) {
    const [decl] = await ctx.resolveDeclarations([ref], {
      select: { kind: true, location: true, syntax: true, name: true },
    });
    return decl;
  }
  async function containers(at: DiagnosticLocation) {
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
          a.location.end -
          a.location.start -
          (b.location.end - b.location.start),
      );
  }

  async function soleCallee(ref: SyntaxRef) {
    const call = callOf(ref)?.call;
    if (!call) return;
    const [result] = await ctx.calleesOf([call]);
    if (
      result?.completeness === "complete" &&
      result.resolvedTargets.length === 1
    )
      return result.resolvedTargets[0];
    return undefined;
  }

  /** Argument substitution is sound only across a plain return. A wrapper with
   * preceding assignments may return a different value for the same parameter. */
  async function forwarded(
    call: Value,
    target: CallTargetInfo,
  ): Promise<Value | undefined> {
    const [returned] = target.returnExpressions;
    if (
      target.isExternal ||
      !target.location ||
      !returned ||
      target.returnExpressions.length !== 1
    )
      return;
    const bodyRef = (await syntax(target.declaration))?.body;
    if (!bodyRef) return;
    if (bodyRef.handleId !== returned.handleId) {
      const body = await syntax(bodyRef);
      if (body?.kind !== "Block" || !body.location) return;
      const nodes = await ctx.findSyntax({ range: body.location });
      const ret = nodes.find(
        (n) =>
          n.kind === "ReturnStatement" &&
          n.expression?.handleId === returned.handleId,
      );
      if (
        !ret ||
        nodes.some(
          (n) =>
            n.ref.handleId !== bodyRef.handleId &&
            !contains(ret.location, n.location),
        )
      )
        return;
    }
    const bindings = new Map<string, Binding>();
    for (const binding of target.parameterBindings) {
      if (!binding.isRest && binding.parameterDeclaration)
        bindings.set(binding.parameterDeclaration.handleId, {
          actual: { ...call, ref: binding.argument },
          scope: target.location,
        });
    }
    return { ref: returned, arguments: bindings };
  }

  /** Follow immutable names and call-site parameter bindings until the requested
   * endpoint is reached. Anchors distinguish a shared binding from separate
   * evaluations of the same expression in different activations. */
  async function trace<T>(
    start: Value,
    executeAt: DiagnosticLocation,
    endpoint: (value: Value) => Promise<T | undefined>,
  ): Promise<Trace<T>> {
    let current = start;
    const anchors = new Set<string>();
    const evidence: Evidence[] = [];
    const seen = new Set<string>();
    while (!seen.has(current.ref.handleId)) {
      seen.add(current.ref.handleId);
      const value = await endpoint(current);
      if (value !== undefined)
        return { value, stoppedAt: current, anchors, evidence };
      const node = await syntax(current.ref);
      if (!node?.location || !node.kind) break;
      if (node.kind === "Identifier") {
        const decl = await declaration(current.ref);
        if (!decl?.declaration || !decl.location || !decl.syntax) break;
        const argument = current.arguments?.get(decl.declaration.handleId);
        if (argument) {
          if (!(await onlyParameterUses(decl, argument.scope, [current.ref])))
            break;
          current = argument.actual;
          continue;
        }
        if (decl.kind !== "VariableDeclaration") break;
        const enclosing = await containers(decl.location);
        // Verule projects declaration lists but does not expose const/let flags.
        const list = enclosing.find(
          (n) => n.kind === "VariableDeclarationList",
        );
        const initializer = (await syntax(decl.syntax))?.initializer;
        if (!list?.text.startsWith("const") || !initializer) break;
        const scope = enclosing.find(
          (n) =>
            functions.has(n.kind) ||
            n.kind === "Block" ||
            n.kind.startsWith("For"),
        );
        if (
          !scope ||
          (!current.arguments && contains(scope.location, executeAt))
        )
          anchors.add(decl.declaration.handleId);
        evidence.push(
          source(
            decl.location,
            "This immutable binding retains the value of its initializer.",
          ),
        );
        current = { ...current, ref: initializer };
      } else if (
        [
          "ParenthesizedExpression",
          "AsExpression",
          "SatisfiesExpression",
        ].includes(node.kind) &&
        node.expression
      ) {
        current = { ...current, ref: node.expression };
      } else if (node.kind === "CallExpression") {
        const target = await soleCallee(current.ref);
        const next = target && (await forwarded(current, target));
        if (!next) break;
        evidence.push(
          source(
            node.location,
            "This wrapper returns the value from the supplied arguments or its enclosing scope.",
          ),
        );
        current = next;
      } else break;
    }
    return { value: undefined, stoppedAt: current, anchors, evidence };
  }

  // A parameter can change even inside a single return expression or another
  // parameter's default initializer. Substitute only the argument reads we traced.
  async function onlyParameterUses(
    decl: NonNullable<Awaited<ReturnType<typeof declaration>>>,
    scope: DiagnosticLocation,
    reads: SyntaxRef[],
  ) {
    if (decl.kind !== "Parameter" || !decl.name || !decl.syntax) return false;
    const allowed = new Set([
      ...reads.map((ref) => ref.handleId),
      (await syntax(decl.syntax))?.name?.handleId,
    ]);
    const uses = await ctx.findSyntax({
      range: scope,
      kinds: ["Identifier"],
      textIncludes: [decl.name],
    });
    const others = await ctx.resolveDeclarations(
      uses.filter((n) => !allowed.has(n.ref.handleId)).map((n) => n.ref),
    );
    return others.every(
      (other) =>
        other.declaration &&
        other.declaration.handleId !== decl.declaration?.handleId,
    );
  }

  /** Both API arguments must read the same parameter in the same activation. */
  async function sameParameter(
    left: Value,
    right: Value,
    parseAt: DiagnosticLocation,
    executeAt: DiagnosticLocation,
  ) {
    if (left.arguments || right.arguments) return false;
    const [l, r] = await Promise.all([
      declaration(left.ref),
      declaration(right.ref),
    ]);
    if (
      !l?.declaration ||
      l.kind !== "Parameter" ||
      l.declaration.handleId !== r?.declaration?.handleId ||
      !l.location ||
      !l.name ||
      !l.syntax
    )
      return false;
    const [owner, parse, execute] = await Promise.all(
      [l.location, parseAt, executeAt].map(async (at) =>
        (await containers(at)).find((n) => functions.has(n.kind)),
      ),
    );
    if (
      !owner ||
      owner.ref.handleId !== parse?.ref.handleId ||
      owner.ref.handleId !== execute?.ref.handleId
    )
      return false;
    return onlyParameterUses(l, owner.location, [left.ref, right.ref]);
  }

  /** Type projection identifies shorthand and renamed values alike. A subsequent
   * dynamic property could replace the effective invocation at runtime. */
  async function invocationField(options: SyntaxRef) {
    const object = await syntax(options);
    if (object?.kind !== "ObjectLiteralExpression" || !object.location) return;
    const [type] = await ctx.typeAt([options]);
    if (!type) return;
    const [shape] = await ctx.projectTypes([type.ref], {
      select: { properties: true },
    });
    const property = shape?.properties.find(
      (p) => p.name === "invocation",
    )?.declaration;
    const field = property && (await syntax(property));
    if (!field?.location || !contains(object.location, field.location)) return;
    const end = field.location.end;
    const members = await ctx.findSyntax({ range: object.location });
    if (
      members.some(
        (n) =>
          n.location.start >= end &&
          ["SpreadAssignment", "ComputedPropertyName"].includes(n.kind),
      )
    )
      return;
    if (field.kind === "PropertyAssignment") return field.initializer;
    if (field.kind === "ShorthandPropertyAssignment") return field.name;
    return undefined;
  }

  return {
    calls,
    callOf,
    syntax,
    soleCallee,
    trace,
    sameParameter,
    invocationField,
  };
}
