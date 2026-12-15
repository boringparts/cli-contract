#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import {
  CliWriteError,
  executeCli,
  parseCliInvocation,
} from "@boringparts/cli-contract";
import {
  isNodeBrokenPipe,
  nodeCliOutput,
  type NodeCliOutputOptions,
} from "@boringparts/cli-contract/node";

import { cli, type Dependencies } from "./index.ts";

export interface ExampleHostOptions {
  readonly argv: readonly string[];
  readonly stdout: NodeCliOutputOptions["stdout"];
  readonly stderr: NodeCliOutputOptions["stderr"];
  readonly readLogs: Dependencies["readLogs"];
}

/**
 * Reports whether an execution failure is a Node broken-pipe error on stdout,
 * leaving stderr pipes, other write failures, and handler errors unhandled.
 */
export function isSilentStdoutBrokenPipe(error: unknown): boolean {
  return (
    error instanceof CliWriteError &&
    error.destination === "stdout" &&
    isNodeBrokenPipe(error)
  );
}

/**
 * Runs the example CLI with caller-supplied arguments, streams, and log source,
 * returning the exit status after pending output settles.
 */
export async function runExampleCli({
  argv,
  stdout,
  stderr,
  readLogs,
}: ExampleHostOptions): Promise<number> {
  // Swap `write` to target another runtime; the Node helper handles stream backpressure and write errors.
  const invocation = parseCliInvocation(cli, argv);
  const write = nodeCliOutput({ stdout, stderr });
  try {
    const result =
      invocation.kind === "parsed"
        ? await executeCli(cli, {
            invocation,
            dependencies: { readLogs },
            write,
          })
        : await executeCli(cli, { invocation, write });
    return result.exitCode;
  } catch (error) {
    if (isSilentStdoutBrokenPipe(error)) {
      return 0;
    }
    throw error;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return (
      realpathSync.native(entry) ===
      realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  // process.exit() can truncate pending stream writes; set exitCode and let Node exit naturally.
  process.exitCode = await runExampleCli({
    argv: process.argv.slice(2),
    stdout: process.stdout,
    stderr: process.stderr,
    readLogs,
  });
}

// Reads log lines from stdin; any AsyncIterable event subscription can replace this.
async function* readLogs() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const message of lines) yield { message };
  } finally {
    lines.close();
  }
}
