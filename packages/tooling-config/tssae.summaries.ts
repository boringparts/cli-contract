import { defineSummaries } from "tssae";

export default defineSummaries({
  id: "cli-contract-identity",
  entries: [
    {
      id: "freeze",
      match: { memberPath: ["Object", "freeze"] },
      instances: {
        completeness: "complete",
        outcome: { kind: "forwards-instance", from: { argIndex: 0 } },
      },
    },
    {
      id: "public-define-cli",
      match: {
        package: "@boringparts/cli-contract",
        version: "0.7.2",
        exportPath: ".",
        memberPath: ["defineCli"],
      },
      // Both calls in defineCli()(definition) return a fresh reference. Only the
      // second call has the public builder's call signature and issues a contract.
      instances: {
        completeness: "complete",
        outcome: { kind: "allocates-fresh-instance" },
      },
    },
  ],
});
