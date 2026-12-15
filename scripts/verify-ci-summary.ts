export interface CiWritableOutput {
  write(chunk: string | Uint8Array): boolean;
}

export interface RequiredJobOutput {
  readonly job: string;
  readonly output: string;
}

export interface EvaluateCiNeedsSummaryOptions {
  readonly requiredOutputs?: readonly RequiredJobOutput[];
}

export interface CiSummaryResult {
  readonly ok: boolean;
  readonly results: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly failures: readonly string[];
  readonly summaryText: string;
}

export interface RunCiSummaryOptions {
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: CiWritableOutput;
  readonly stderr?: CiWritableOutput;
}

const usageMessage =
  "Usage: node --conditions=source scripts/verify-ci-summary.ts --require <job-id> [--require <job-id> ...] [--require-output <job-id>.<output-name> ...] [--needs-json <json>]";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRequiredOutputs(
  requiredOutputs: readonly RequiredJobOutput[],
  requiredJobSet: ReadonlySet<string>,
): readonly RequiredJobOutput[] {
  const seenOutputs = new Set<string>();
  const normalized: RequiredJobOutput[] = [];
  for (const item of requiredOutputs) {
    const job = item.job.trim();
    const output = item.output.trim();
    if (job === "" || output === "") {
      throw new Error(
        "Required job output must specify non-empty job and output names",
      );
    }
    if (!requiredJobSet.has(job)) {
      throw new Error(
        `Required output ${job}.${output} references a job not listed in required jobs`,
      );
    }
    const key = `${job}.${output}`;
    if (seenOutputs.has(key)) {
      throw new Error(`Duplicate required job output: ${key}`);
    }
    seenOutputs.add(key);
    normalized.push({ job, output });
  }
  return normalized;
}

function isSingleTokenOutputValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.trim() === value &&
    !/[\s/\\]/.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

/**
 * Evaluates a GitHub Actions `needs` JSON context against a non-empty list of
 * required upstream job IDs and optional required outputs, failing unless
 * every job exists with `result: "success"` and every required output is valid.
 */
export function evaluateCiNeedsSummary(
  requiredJobs: readonly string[],
  needsJson: string,
  options: EvaluateCiNeedsSummaryOptions = {},
): CiSummaryResult {
  if (requiredJobs.length === 0) {
    throw new Error(
      "CI summary requires at least one required job; an empty check set cannot pass",
    );
  }

  const seenJobs = new Set<string>();
  const normalizedJobs: string[] = [];
  for (const job of requiredJobs) {
    const trimmed = job.trim();
    if (trimmed === "") {
      throw new Error("Required job ID cannot be empty");
    }
    if (seenJobs.has(trimmed)) {
      throw new Error(`Duplicate required job ID: ${trimmed}`);
    }
    seenJobs.add(trimmed);
    normalizedJobs.push(trimmed);
  }
  const normalizedOutputs = normalizeRequiredOutputs(
    options.requiredOutputs ?? [],
    seenJobs,
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(needsJson);
  } catch (error) {
    throw new Error(
      `CI summary needs context is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("CI summary needs context must be a JSON object");
  }

  const results: Record<string, string> = {};
  const outputs: Record<string, string> = {};
  const failures: string[] = [];
  const lines: string[] = [];

  for (const job of normalizedJobs) {
    if (!Object.hasOwn(parsed, job)) {
      results[job] = "missing";
      failures.push(`${job}: missing from needs context`);
      lines.push(`${job}: missing`);
      continue;
    }

    const entry = parsed[job];
    if (!isPlainRecord(entry)) {
      results[job] = "invalid";
      failures.push(`${job}: entry in needs context must be an object`);
      lines.push(`${job}: invalid`);
      continue;
    }

    const status = entry.result;
    if (typeof status !== "string" || status.trim() === "") {
      results[job] = "missing-result";
      failures.push(`${job}: missing string result status`);
      lines.push(`${job}: missing-result`);
      continue;
    }

    results[job] = status;
    lines.push(`${job}: ${status}`);
    if (status !== "success") {
      failures.push(`${job}: expected "success", got "${status}"`);
    }
  }

  for (const { job, output } of normalizedOutputs) {
    const key = `${job}.outputs.${output}`;
    const entry = Object.hasOwn(parsed, job) ? parsed[job] : undefined;
    if (!isPlainRecord(entry) || !isPlainRecord(entry.outputs)) {
      failures.push(`${key}: missing job outputs`);
      lines.push(`${key}: missing`);
      continue;
    }
    const rawValue = Object.hasOwn(entry.outputs, output)
      ? entry.outputs[output]
      : undefined;
    if (typeof rawValue !== "string") {
      failures.push(`${key}: missing string output`);
      lines.push(`${key}: missing`);
      continue;
    }
    if (!isSingleTokenOutputValue(rawValue)) {
      failures.push(
        `${key}: output must be a non-empty single-token value, got ${JSON.stringify(rawValue)}`,
      );
      lines.push(`${key}: invalid`);
      continue;
    }
    outputs[key] = rawValue;
    lines.push(`${key}: ${rawValue}`);
  }

  return {
    ok: failures.length === 0,
    results,
    ...(normalizedOutputs.length > 0 ? { outputs } : {}),
    failures,
    summaryText: lines.join("\n"),
  };
}

function parseRequiredOutputFlag(value: string): RequiredJobOutput {
  const dotIndex = value.indexOf(".");
  if (dotIndex <= 0 || dotIndex >= value.length - 1) {
    throw new Error(usageMessage);
  }
  const job = value.slice(0, dotIndex).trim();
  const output = value.slice(dotIndex + 1).trim();
  if (job === "" || output === "") {
    throw new Error(usageMessage);
  }
  return { job, output };
}

function parseCiSummaryArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): {
  readonly requiredJobs: readonly string[];
  readonly requiredOutputs: readonly RequiredJobOutput[];
  readonly needsJson: string;
} {
  const values = args[0] === "--" ? args.slice(1) : args;
  const requiredJobs: string[] = [];
  const requiredOutputs: RequiredJobOutput[] = [];
  let cliNeedsJson: string | undefined;

  for (let index = 0; index < values.length; index++) {
    const flag = values[index];
    if (flag === "--require") {
      const value = values[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(usageMessage);
      }
      requiredJobs.push(value);
      index++;
    } else if (flag === "--require-output") {
      const value = values[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(usageMessage);
      }
      requiredOutputs.push(parseRequiredOutputFlag(value));
      index++;
    } else if (flag === "--needs-json") {
      if (cliNeedsJson !== undefined) {
        throw new Error(usageMessage);
      }
      const value = values[index + 1];
      if (value === undefined) {
        throw new Error(usageMessage);
      }
      cliNeedsJson = value;
      index++;
    } else {
      throw new Error(usageMessage);
    }
  }

  if (requiredJobs.length === 0) {
    throw new Error(
      `CI summary requires at least one --require <job-id> (${usageMessage})`,
    );
  }

  const envNeedsJson = Object.hasOwn(env, "CI_SUMMARY_NEEDS_JSON")
    ? env.CI_SUMMARY_NEEDS_JSON
    : undefined;
  if (cliNeedsJson !== undefined && envNeedsJson !== undefined) {
    throw new Error(
      "Conflicting inputs: both --needs-json and CI_SUMMARY_NEEDS_JSON were provided",
    );
  }

  const needsJson = cliNeedsJson ?? envNeedsJson;
  if (needsJson === undefined || needsJson.trim() === "") {
    throw new Error(
      "Missing CI summary needs JSON (pass --needs-json or set CI_SUMMARY_NEEDS_JSON)",
    );
  }

  return { requiredJobs, requiredOutputs, needsJson };
}

/**
 * CLI entrypoint helper that evaluates required CI job outcomes and returns
 * process exit status `0` on full success or `1` on any missing/non-success job.
 */
export async function runCiSummary(
  options: RunCiSummaryOptions = {},
): Promise<number> {
  const args = options.args ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const { requiredJobs, requiredOutputs, needsJson } = parseCiSummaryArgs(
    args,
    env,
  );
  const summary = evaluateCiNeedsSummary(requiredJobs, needsJson, {
    requiredOutputs,
  });
  stdout.write(`${summary.summaryText}\n`);

  if (!summary.ok) {
    stderr.write(
      `CI summary failed (${summary.failures.length} check(s) did not succeed):\n- ${summary.failures.join("\n- ")}\n`,
    );
    return 1;
  }

  stdout.write(
    `CI summary passed: ${requiredJobs.length} required job(s) succeeded.\n`,
  );
  return 0;
}

if (import.meta.main) {
  void runCiSummary()
    .then((status) => {
      process.exitCode = status;
    })
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`CI summary failed: ${detail}\n`);
      process.exitCode = 1;
    });
}
