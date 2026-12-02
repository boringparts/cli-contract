import type {
  CallRef,
  DiagnosticLocation,
  Evidence,
  RuleContext,
  SyntaxRef,
} from "@boringparts/verule";

import { registeredCallbacks } from "./cli-registrations.ts";

// Global console methods that can write to a process stream.
const consoleOutput = new Set([
  "assert",
  "clear",
  "count",
  "countReset",
  "debug",
  "dir",
  "dirxml",
  "error",
  "group",
  "groupCollapsed",
  "info",
  "log",
  "table",
  "timeEnd",
  "timeLog",
  "trace",
  "warn",
]);

type Effect = "output" | "exit";

function hostEffect(
  source: string,
  path: readonly string[],
): Effect | undefined {
  if (
    source === "console" &&
    path.length === 1 &&
    consoleOutput.has(path[0] ?? "")
  )
    return "output";
  if (source === "process") {
    if (path.length === 1 && path[0] === "exit") return "exit";
    if (
      path.length === 2 &&
      (path[0] === "stdout" || path[0] === "stderr") &&
      path[1] === "write"
    )
      return "output";
  }
  return undefined;
}

type Edge = { at: DiagnosticLocation; targets: readonly DiagnosticLocation[] };

function contains(scope: DiagnosticLocation, site: DiagnosticLocation) {
  return (
    scope.file === site.file &&
    scope.start <= site.start &&
    site.end <= scope.end
  );
}

// callEffects establishes reachability. Keep only the helper edges on the path to this call.
function pathEvidence(
  root: DiagnosticLocation,
  sink: DiagnosticLocation,
  edges: readonly Edge[],
): Evidence[] {
  const queue = [{ scope: root, path: [] as Evidence[] }];
  const visited = new Set<string>();
  for (const { scope, path } of queue) {
    if (contains(scope, sink)) return path;
    for (const edge of edges) {
      if (!contains(scope, edge.at)) continue;
      for (const target of edge.targets) {
        const key = `${target.file}:${target.start}`;
        if (visited.has(key)) continue;
        visited.add(key);
        queue.push({
          scope: target,
          path: [
            ...path,
            {
              kind: "source",
              message: "The registered callback reaches this helper call.",
              at: edge.at,
            },
          ],
        });
      }
    }
  }
  return [];
}

async function helperEdges(
  ctx: RuleContext,
  calls: readonly CallRef[],
): Promise<Edge[]> {
  const locations = await ctx.projectCalls(calls, {
    select: { location: true },
  });
  return (await ctx.calleesOf(calls)).flatMap((c, i) => {
    const location = locations[i]?.location;
    return location
      ? [
          {
            at: location,
            targets: c.resolvedTargets.flatMap((t) =>
              t.location && !t.isExternal ? [t.location] : [],
            ),
          },
        ]
      : [];
  });
}

const hostDeclaration =
  /(?:^|\/)@types\/node\/(?:web-globals\/)?(?:globals|console|process)\.d\.ts$|(?:^bundled:\/libs\/|\/typescript\/lib\/)lib\.(?:dom|webworker)\.d\.ts$/u;

type HostSource = { ref: SyntaxRef; name: string; prefix: string[] };

async function hostSources(ctx: RuleContext, effect: Effect) {
  const names = effect === "output" ? ["process", "console"] : ["process"];
  const imported = (
    await ctx.moduleDependencies({ kinds: ["import", "export"] })
  ).filter((d) =>
    names.some((n) => d.specifier === n || d.specifier === `node:${n}`),
  );
  const bindings = imported.flatMap((dep) =>
    dep.bindings.flatMap((binding) => {
      const name = dep.specifier?.replace(/^node:/u, "");
      const key = binding.importedName;
      return name && binding.localName
        ? [
            {
              name,
              local: binding.localName,
              file: dep.file,
              ref: binding.syntax,
              prefix: key && key !== "default" && key !== "*" ? [key] : [],
            },
          ]
        : [];
    }),
  );
  const aliases = await ctx.resolveDeclarations(bindings.map((b) => b.ref));
  const imports = new Map<string, (typeof bindings)[number]>();
  for (const [index, binding] of bindings.entries()) {
    const declaration = aliases[index]?.declaration;
    if (declaration)
      imports.set(
        `${binding.file}:${binding.local}:${declaration.handleId}`,
        binding,
      );
  }
  const nodes = await ctx.findSyntax({
    kinds: ["Identifier", "PropertyAccessExpression"],
    textIncludes: [...new Set([...names, ...bindings.map((b) => b.local)])],
  });
  const declarations = await ctx.resolveDeclarations(
    nodes.map((n) => n.ref),
    { select: { name: true, location: true } },
  );
  const memberNames = new Set(
    nodes
      .filter((n) => n.kind === "PropertyAccessExpression")
      .map((n) => `${n.location.file}:${n.location.end}`),
  );
  const sources = new Map<string, HostSource>();
  for (const [i, node] of nodes.entries()) {
    const d = declarations[i];
    const importedBinding = imports.get(
      `${node.location.file}:${node.text}:${d?.declaration?.handleId}`,
    );
    if (
      importedBinding &&
      !memberNames.has(`${node.location.file}:${node.location.end}`)
    ) {
      sources.set(node.ref.handleId, {
        ref: node.ref,
        name: importedBinding.name,
        prefix: importedBinding.prefix,
      });
    } else if (
      d?.name &&
      names.includes(d.name) &&
      hostDeclaration.test(d.location?.file ?? "")
    ) {
      sources.set(node.ref.handleId, {
        ref: node.ref,
        name: d.name,
        prefix: [],
      });
    }
  }
  return sources;
}

/** Trace the selected host effect from contract registration to the invoked global method. */
export async function checkHostEffect(
  ctx: RuleContext,
  effect: Effect,
  message: string,
) {
  const roots = await registeredCallbacks(ctx);
  if (!roots.length) return;
  const effects = await ctx.callEffects({
    targets: roots.map((root) => root.callback),
    followCallbacks: true,
    includeReads: false,
    includeWrites: false,
  });
  const sources = await hostSources(ctx, effect);
  if (!sources.size) return;
  const calls = await ctx.projectCalls(
    [
      ...new Map(
        effects.flatMap((e) => e.calls.map((c) => [c.handleId, c] as const)),
      ).values(),
    ],
    { select: { callee: true, location: true } },
  );
  const targets = calls.flatMap((call) => (call.callee ? [call.callee] : []));
  if (!targets.length) return;
  const flow = await ctx.valuePropagation({
    from: [...sources.values()].map((s) => s.ref),
    to: targets,
    includeMemberAccess: true,
  });
  const matches = new Map(
    flow.results.flatMap((r) => {
      if (r.status !== "proved") return [];
      const source = sources.get(r.from.handleId);
      const path =
        source &&
        r.paths.find(
          (p) =>
            hostEffect(source.name, [...source.prefix, ...p.sourcePath]) ===
            effect,
        );
      return path ? [[r.to.handleId, path] as const] : [];
    }),
  );
  const edges = new Map<string, Edge[]>();
  for (const call of calls) {
    const path = call.callee && matches.get(call.callee.handleId);
    if (!path) continue;
    const reached = effects.find((e) =>
      e.calls.some((c) => c.handleId === call.call.handleId),
    );
    const root =
      reached &&
      roots.find((r) => r.callback.handleId === reached.target.handleId);
    const at =
      root &&
      (await ctx.syntaxOf([root.callback], { select: { location: true } }))[0]
        ?.location;
    if (!root || !at || !reached) continue;
    let chain: Evidence[] = [];
    if (!contains(at, call.location)) {
      let outgoing = edges.get(root.callback.handleId);
      if (!outgoing) {
        outgoing = await helperEdges(ctx, reached.calls);
        edges.set(root.callback.handleId, outgoing);
      }
      chain = pathEvidence(at, call.location, outgoing);
    }
    ctx.report({
      at: call.location,
      message,
      basis: [
        {
          kind: "source",
          at: root.at,
          message:
            "The CLI contract registers the handler or text presenters here.",
        },
        {
          kind: "source",
          at,
          message: "The registered callback executes here.",
        },
        ...chain,
        path,
      ],
    });
  }
}
