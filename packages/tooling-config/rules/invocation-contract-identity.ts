import {
  defineRule,
  isSameInstance,
  type DiagnosticLocation,
  type Evidence,
  type SyntaxRef,
} from "@boringparts/verule";

import { identityFlow, source, type Value } from "../identity-flow.ts";
import summaries from "../tssae.summaries.ts";

type Construction = {
  at: SyntaxRef;
  origins: Set<string>;
  evidence: Evidence[];
};

/** Repeated reads of a lazy cache can have different allocation contexts.
 * Require a fresh evaluation on
 * every return path in addition to the engine's complete allocation evidence. */
export const invocationContractIdentity = defineRule({
  id: "invocation-contract-identity",
  description:
    "Execute each CLI invocation with the contract instance that issued it.",
  async run(ctx) {
    const flow = await identityFlow(ctx);
    const executions = [...flow.calls.values()].filter(
      (c) => c.role === "executeCli",
    );
    if (!executions.length) return;

    async function builderOrigins(ref: SyntaxRef) {
      const call = flow.callOf(ref);
      if (!call?.signature || !call.node.expression) return;
      const [signature] = await ctx.projectSignatures([call.signature], {
        select: { declaration: true },
      });
      if (!signature?.declaration) return;
      const [builder] = await ctx.resolveDeclarations([signature.declaration], {
        select: { kind: true, containerName: true, location: true },
      });
      if (
        builder?.kind !== "CallSignature" ||
        builder.containerName !== "DefineCli" ||
        !builder.location
      )
        return;
      const factory = await flow.trace(
        { ref: call.node.expression },
        call.node.location,
        async ({ ref }) => {
          const factoryCall = flow.callOf(ref);
          if (factoryCall?.role !== "defineCli" || !factoryCall.signature)
            return;
          const [signature] = await ctx.projectSignatures(
            [factoryCall.signature],
            { select: { location: true } },
          );
          return signature?.location ?? undefined;
        },
      );
      if (factory.value?.file !== builder.location.file) return;

      const [result] = await ctx.resolveInstances([ref]);
      if (result?.status !== "proved") return;
      const origins = new Set<string>();
      for (const instance of result.instances) {
        if (!instance.originSyntax) return;
        if (instance.originKind === "summary-allocation") {
          if (
            instance.summaryId !== summaries.id ||
            instance.originSyntax.handleId !== ref.handleId
          )
            return;
        } else if (
          instance.originKind !== "allocation" ||
          (await flow.syntax(instance.originSyntax))?.kind !==
            "ObjectLiteralExpression"
        )
          return;
        origins.add(instance.originSyntax.handleId);
      }
      return origins;
    }

    async function construction(
      ref: SyntaxRef,
      seen: Set<string>,
    ): Promise<Construction | undefined> {
      const call = flow.callOf(ref);
      if (!call || seen.has(ref.handleId)) return;
      const origins = await builderOrigins(ref);
      if (origins)
        return {
          at: ref,
          origins,
          evidence: [
            source(
              call.node.location,
              "Calling this public CLI builder constructs a fresh contract.",
            ),
          ],
        };
      const target = await flow.soleCallee(ref);
      if (!target || target.isExternal || !target.returnExpressions.length)
        return;
      const branches: Construction[] = [];
      for (const returned of target.returnExpressions) {
        const fresh = await construction(
          returned,
          new Set(seen).add(ref.handleId),
        );
        if (!fresh) return;
        branches.push(fresh);
      }
      return {
        at: ref,
        origins: new Set(branches.flatMap((b) => [...b.origins])),
        evidence: [
          source(
            call.node.location,
            "Every return from this factory evaluates a fresh CLI constructor.",
          ),
          ...branches.flatMap((b) => b.evidence),
        ],
      };
    }

    function gap(at: DiagnosticLocation, reason: string) {
      ctx.recordGaps(
        [
          {
            kind: "invocation-contract-identity-undetermined",
            message: reason,
            at,
          },
        ],
        { relatedLocation: at },
      );
      ctx.checkpoint("contract-identity", at, "info", () => ({
        verdict: "unknown",
        reason,
      }));
    }
    for (const { node } of executions) {
      const [contract, options] = node.arguments ?? [];
      const invocation = options && (await flow.invocationField(options));
      const parsed =
        invocation &&
        (await flow.trace({ ref: invocation }, node.location, async (value) => {
          const call = flow.callOf(value.ref);
          const argument = call?.node.arguments?.[0];
          if (call?.role === "parseCliInvocation" && argument)
            return {
              contract: { ...value, ref: argument },
              at: call.node.location,
            };
          return undefined;
        }));
      if (!contract || !parsed?.value) {
        gap(
          node.location,
          "Could not trace the effective invocation property to its public parser.",
        );
        continue;
      }

      const traceContract = (value: Value) =>
        flow.trace(value, node.location, ({ ref }) =>
          construction(ref, new Set()),
        );
      const [left, right] = await Promise.all([
        traceContract(parsed.value.contract),
        traceContract({ ref: contract }),
      ]);
      if (
        [...left.anchors].some((anchor) => right.anchors.has(anchor)) ||
        (!left.value &&
          !right.value &&
          (await flow.sameParameter(
            left.stoppedAt,
            right.stoppedAt,
            parsed.value.at,
            node.location,
          )))
      ) {
        ctx.checkpoint("contract-identity", node.location, "exclude", () => ({
          verdict: "same",
          reason: "Both arguments retain the same immutable binding.",
        }));
        continue;
      }
      const parsing = left.value;
      const executing = right.value;
      if (
        !parsing ||
        !executing ||
        parsing.at.handleId === executing.at.handleId
      ) {
        gap(
          node.location,
          "Separate evaluations that each construct a fresh contract could not be proved.",
        );
        continue;
      }
      const [first, second] = await ctx.resolveInstances([
        parsing.at,
        executing.at,
      ]);
      if (
        first?.status !== "proved" ||
        second?.status !== "proved" ||
        !first.instances.every(
          (i) => i.originSyntax && parsing.origins.has(i.originSyntax.handleId),
        ) ||
        !second.instances.every(
          (i) =>
            i.originSyntax && executing.origins.has(i.originSyntax.handleId),
        ) ||
        first.instances.some((a) =>
          second.instances.some((b) => isSameInstance(a.ref, b.ref)),
        )
      ) {
        gap(
          node.location,
          "The allocation origins of the two constructions are incomplete or overlap.",
        );
        continue;
      }
      ctx.checkpoint("contract-identity", node.location, "pass", () => ({
        verdict: "different",
      }));
      ctx.report({
        at: node.location,
        message:
          "This invocation was parsed by a different CLI contract instance.",
        basis: [
          ...parsed.evidence,
          source(parsed.value.at, "The public parser issued this invocation."),
          ...left.evidence,
          ...parsing.evidence,
          ...right.evidence,
          ...executing.evidence,
          first,
          second,
        ],
      });
    }
  },
});
