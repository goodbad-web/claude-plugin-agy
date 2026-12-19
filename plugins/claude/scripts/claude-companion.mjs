#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  ensureClaudeAvailable,
  getClaudeAuthStatus,
  getClaudeAvailability,
  normalizeEffort,
  normalizeModel,
  parseStructuredOutput,
  runClaudeTurn,
  terminateClaudeProcessTree,
  VALID_EFFORTS
} from "./lib/claude.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { terminateProcessTree } from "./lib/process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { generateJobId, updateState, upsertJob, writeJobFile } from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  reconcileStaleJobs,
  resolveCancelableJob,
  resolveOnlyActiveJob,
  resolveResultJob,
  resolveWaitableResultJob
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  validateReviewResultShape
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
// A foreground review runs in a detached worker and the command only follows it, for at most this
// long. A terminal tool that cuts the command off then loses nothing: the job keeps its result,
// and `status` and `result` find it by the id the command prints.
const DEFAULT_WAIT_BUDGET_MS = 9 * 60 * 1000;
const WAIT_BUDGET_ENV = "CLAUDE_AGY_WAIT_BUDGET_MS";
const FOLLOW_POLL_INTERVAL_MS = 250;
const RESULT_WAIT_POLL_INTERVAL_MS = 1000;
const LOG_LINE_PATTERN = /^\[\d{4}-\d{2}-\d{2}T[^\]]*Z\] (.*)$/;
const COMPANION = "node <plugin>/scripts/claude-companion.mjs";

const USAGE = {
  setup: `${COMPANION} setup [--json]`,
  review: `${COMPANION} review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <opus|sonnet|model-id>] [--effort <${VALID_EFFORTS.join("|")}>] [--wait-budget-ms <ms>] [--json]`,
  "adversarial-review": `${COMPANION} adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <opus|sonnet|model-id>] [--effort <level>] [--wait-budget-ms <ms>] [--json] [focus text]`,
  status: `${COMPANION} status [job-id] [--all] [--wait] [--timeout-ms <ms>] [--json]`,
  result: `${COMPANION} result [job-id] [--wait] [--wait-budget-ms <ms>] [--json]`,
  cancel: `${COMPANION} cancel [job-id] [--json]`
};

function printUsage(subcommand = null) {
  const lines = subcommand && USAGE[subcommand] ? [USAGE[subcommand]] : Object.values(USAGE);
  console.log(["Usage:", ...lines.map((line) => `  ${line}`)].join("\n"));
}

/** `--help` in a command that takes focus text is a help request only when it stands alone. */
function isHelpRequest(positionals) {
  return positionals.length === 1 && (positionals[0] === "--help" || positionals[0] === "-h");
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

/** A single argument is the raw argument string of a command; split it like a shell would. */
function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

// No single-letter aliases: focus text often contains `-m` or `-C`.
function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), config);
}

function resolveCommandCwd(options = {}) {
  if (!options.cwd) {
    return process.cwd();
  }
  const cwd = path.resolve(process.cwd(), options.cwd);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new Error(`--cwd ${options.cwd} is not a directory.`);
  }
  return cwd;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

/** The model and effort of a run: the command's own choice, else opus at effort high. */
function resolveModelChoice(options) {
  return {
    model: normalizeModel(options.model) ?? DEFAULT_MODEL,
    effort: normalizeEffort(options.effort) ?? DEFAULT_EFFORT
  };
}

function handleSetup(argv) {
  const { options } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  const availability = getClaudeAvailability();
  const auth = availability.available
    ? getClaudeAuthStatus()
    : { verified: false, loggedIn: false, subscription: false, detail: "not checked (claude is not available)" };
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  const nodeSupported = nodeMajor > 18 || (nodeMajor === 18 && nodeMinor >= 18);
  const nextSteps = [];
  if (!nodeSupported) {
    nextSteps.push("Install Node.js 18.18 or later: https://nodejs.org");
  }
  if (!availability.available) {
    nextSteps.push("Install Claude Code: https://claude.com/claude-code (or set CLAUDE_AGY_CLAUDE_BIN to the claude binary).");
  } else if (!auth.subscription) {
    nextSteps.push("Run `claude` in a terminal and sign in with /login using your Claude subscription (claude.ai).");
  }
  if (nextSteps.length === 0) {
    nextSteps.push("Run /claude-review for a Claude review of your changes, or /claude-adversarial-review to challenge the design.");
  }
  const report = {
    ready: availability.available && auth.subscription && nodeSupported,
    node: { version: process.versions.node, detail: `${process.versions.node}${nodeSupported ? "" : " (needs 18.18 or later)"}` },
    claude: { available: availability.available, detail: availability.available ? `${availability.detail} (${availability.bin})` : availability.detail },
    auth,
    defaultModel: DEFAULT_MODEL,
    defaultEffort: DEFAULT_EFFORT,
    nextSteps
  };
  resolveCommandCwd(options);
  outputCommandResult(report, renderSetupReport(report), options.json);
  if (!report.ready) {
    process.exitCode = 1;
  }
}

function buildReviewPrompt(templateName, context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, templateName);
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content,
    OUTPUT_SCHEMA: fs.readFileSync(REVIEW_SCHEMA, "utf8").trim()
  });
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/claude-review\` runs the standard review and does not take focus text. Use \`/claude-adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }
  if (target.mode !== "working-tree" && target.mode !== "branch") {
    throw new Error("This `/claude-review` target is not supported. Use `/claude-adversarial-review` for custom targeting.");
  }
}

function reviewFailureMessage(result) {
  return result.error?.message || String(result.stderr ?? "").trim() || `claude exited with status ${result.status}.`;
}

/**
 * Says why a review cannot be relied on: `kind` names the cause (`quota`, `capacity`,
 * `authentication`, `timeout`, `unavailable`, `model`, `invalid-output`, ...). `null` for a
 * complete review, whatever its verdict.
 */
function describeReviewFailure(result, parsed) {
  if (result.status !== 0) {
    return { kind: result.error?.kind ?? "unknown", message: reviewFailureMessage(result) };
  }
  if (!parsed.parsed) {
    return { kind: "invalid-output", message: `Claude did not return valid review JSON: ${parsed.parseError}` };
  }
  const shapeError = validateReviewResultShape(parsed.parsed);
  if (shapeError) {
    return { kind: "invalid-output", message: `Claude returned JSON with an unexpected review shape: ${shapeError}` };
  }
  return null;
}

async function executeReviewRun(request) {
  ensureClaudeAvailable();
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, { base: request.base, scope: request.scope });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    validateNativeReviewRequest(target, focusText);
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildReviewPrompt(reviewName === "Review" ? "review" : "adversarial-review", context, focusText);
  const result = await runClaudeTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort,
    jsonSchemaPath: REVIEW_SCHEMA,
    onProgress: request.onProgress
  });
  const failureMessage = result.status === 0 ? null : reviewFailureMessage(result);
  // A failed run's text is partial output, never a review: parsing it could hide the failure.
  const parsed =
    result.status === 0
      ? parseStructuredOutput(result.finalMessage, { structuredOutput: result.structuredOutput, failureMessage })
      : { parsed: null, parseError: failureMessage, rawOutput: String(result.finalMessage ?? "").trim() };
  const failure = describeReviewFailure(result, parsed);
  const payload = {
    review: reviewName,
    target,
    failure,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary,
      inputMode: context.inputMode,
      omittedFiles: context.omittedFiles
    },
    claude: {
      status: result.status,
      model: result.model,
      requestedModel: request.model,
      effort: request.effort,
      stderr: result.stderr,
      finalMessage: result.finalMessage,
      deniedTools: result.deniedTools,
      usage: result.usage,
      error: result.error
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError
  };

  return {
    exitStatus: failure ? 1 : 0,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      deniedTools: result.deniedTools,
      model: result.model ?? request.model,
      effort: request.effort,
      usage: result.usage,
      failureMessage
    }),
    summary: failure
      ? firstMeaningfulLine(failure.message, `${reviewName} failed.`)
      : parsed.parsed?.summary ?? `${reviewName} finished.`,
    errorMessage: failure?.message ?? null
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: `Claude ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function createCompanionJob({ kind, title, workspaceRoot, summary }) {
  return createJobRecord({
    id: generateJobId("review"),
    kind,
    kindLabel: kind,
    title,
    workspaceRoot,
    jobClass: "review",
    summary
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function spawnDetachedJobWorker(cwd, jobId) {
  const child = spawn(process.execPath, [SCRIPT_PATH, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

/** Records a job and starts its detached worker; the record is written first, so the worker finds it. */
function enqueueDetachedJob(cwd, job, request, followed) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, followed ? "Started in a detached worker." : "Queued for background execution.");
  const queuedRecord = { ...job, status: "queued", phase: "queued", pid: null, logFile, request };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);
  const child = spawnDetachedJobWorker(cwd, job.id);
  // Record the worker only while the job waits for it: a cancel may already have closed it, and
  // the worker itself may already have recorded its own state.
  updateState(job.workspaceRoot, (state) => {
    const entry = state.jobs.find((candidate) => candidate.id === job.id);
    if (entry && entry.status === "queued") {
      entry.pid = child.pid ?? null;
    }
  });
  return { jobId: job.id, status: "queued", title: job.title, summary: job.summary, logFile };
}

function resolveWaitBudgetMs(value) {
  const raw = value ?? process.env[WAIT_BUDGET_ENV];
  if (raw == null || String(raw).trim() === "") {
    return DEFAULT_WAIT_BUDGET_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`--wait-budget-ms must be a number of milliseconds, not "${raw}".`);
  }
  return parsed;
}

/** Copies the worker's progress lines from the job log to stderr. */
function createLogTail(logFile) {
  let offset = 0;
  let pending = "";
  return () => {
    let chunk = "";
    try {
      const size = fs.statSync(logFile).size;
      if (size <= offset) {
        return;
      }
      const fd = fs.openSync(logFile, "r");
      try {
        const buffer = Buffer.alloc(size - offset);
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        chunk = buffer.toString("utf8");
        offset = size;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const match = LOG_LINE_PATTERN.exec(line);
      // The final output block goes to stdout; its title line is not progress.
      if (match && match[1].trim() && match[1].trim() !== "Final output") {
        process.stderr.write(`[claude] ${match[1].trim()}\n`);
      }
    }
  };
}

function renderStillRunning(payload) {
  const minutes = Math.round(payload.waitBudgetMs / 6000) / 10;
  return [
    `${payload.title} ${payload.jobId} is still running: this command stopped following it after ${minutes} minute(s), and Claude keeps working in the background.`,
    `- Wait for it and read the result: /claude-result ${payload.jobId} --wait`,
    `- Stop it: /claude-cancel ${payload.jobId}`,
    ""
  ].join("\n");
}

function renderQueuedLaunch(payload) {
  return [
    `${payload.title} started in the background as ${payload.jobId}.`,
    `- Progress: /claude-status ${payload.jobId}`,
    `- Result: /claude-result ${payload.jobId} --wait`,
    ""
  ].join("\n");
}

function finishFollowedJob(stored, options = {}) {
  if (stored.status === "cancelled") {
    throw Object.assign(new Error(`Claude job ${stored.id} was cancelled.`), { failureKind: "cancelled" });
  }
  if (stored.rendered == null && stored.result == null) {
    // The run failed before Claude answered, for example outside a git repository.
    throw new Error(stored.errorMessage || `Claude job ${stored.id} ${stored.status} without output.`);
  }
  outputResult(options.json ? stored.result : stored.rendered ?? "", options.json);
  if (stored.status !== "completed") {
    process.exitCode = 1;
  }
}

/** Starts a review in a detached worker and follows it until it finishes or the wait budget runs out. */
async function runDetachedAndFollow(cwd, job, request, options) {
  const { waitBudgetMs } = options;
  const { logFile } = enqueueDetachedJob(cwd, job, request, true);
  const tail = options.json ? () => {} : createLogTail(logFile);
  const deadline = Date.now() + waitBudgetMs;
  let lastReconcile = Date.now();

  for (;;) {
    tail();
    const stored = readStoredJob(job.workspaceRoot, job.id);
    if (stored && !isActiveJobStatus(stored.status)) {
      tail();
      finishFollowedJob(stored, options);
      return;
    }
    if (Date.now() >= deadline) {
      break;
    }
    if (Date.now() - lastReconcile >= 2000) {
      // A worker that died without a word is marked failed here, so the loop ends.
      reconcileStaleJobs(job.workspaceRoot);
      lastReconcile = Date.now();
    }
    await sleep(Math.min(FOLLOW_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
  }

  appendLogLine(logFile, `The command that started this job stopped following it after ${waitBudgetMs} ms; the job continues.`);
  const payload = { jobId: job.id, status: "running", stillRunning: true, title: job.title, summary: job.summary, waitBudgetMs, logFile };
  outputCommandResult(payload, renderStillRunning(payload), options.json);
}

function failureKindOf(error) {
  return error instanceof Error && "failureKind" in error && typeof error.failureKind === "string" ? error.failureKind : null;
}

/** With `--json`, a review that could not run still prints JSON with a `failure`. */
function outputReviewError(error) {
  const message = error instanceof Error ? error.message : String(error);
  outputResult({ failure: { kind: failureKindOf(error) ?? "error", message } }, true);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function handleReviewCommand(argv, reviewName) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd", "wait-budget-ms"],
    booleanOptions: ["json", "background", "wait"]
  });
  if (isHelpRequest(positionals)) {
    printUsage(reviewName === "Review" ? "review" : "adversarial-review");
    return;
  }

  try {
    const cwd = resolveCommandCwd(options);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const focusText = positionals.join(" ").trim();
    ensureGitRepository(cwd);
    const target = resolveReviewTarget(cwd, { base: options.base, scope: options.scope });
    if (reviewName === "Review") {
      validateNativeReviewRequest(target, focusText);
    }
    const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
    const { model, effort } = resolveModelChoice(options);
    ensureClaudeAvailable();

    const metadata = buildReviewJobMetadata(reviewName, target);
    const job = createCompanionJob({ ...metadata, workspaceRoot });
    const request = { cwd, base: options.base ?? null, scope: options.scope ?? null, model, effort, focusText, reviewName };

    if (options.background && !options.wait) {
      const payload = enqueueDetachedJob(cwd, job, request, false);
      outputCommandResult(payload, renderQueuedLaunch(payload), options.json);
      return;
    }
    await runDetachedAndFollow(cwd, job, request, { json: options.json, waitBudgetMs });
  } catch (error) {
    if (!options.json) {
      throw error;
    }
    outputReviewError(error);
  }
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, { valueOptions: ["cwd", "job-id"] });
  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const workspaceRoot = resolveWorkspaceRoot(resolveCommandCwd(options));
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }
  if (storedJob.status !== "queued") {
    // Cancelled before the worker started, or another worker already took it.
    appendLogLine(storedJob.logFile ?? null, `Worker not started: the job is ${storedJob.status}.`);
    return;
  }
  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its request payload.`);
  }

  const { logFile, progress } = createTrackedProgress({ ...storedJob, workspaceRoot }, { logFile: storedJob.logFile ?? null });
  await runTrackedJob({ ...storedJob, workspaceRoot, logFile }, () => executeReviewRun({ ...request, onProgress: progress }), { logFile });
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);
  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }
  return { ...snapshot, waitTimedOut: isActiveJobStatus(snapshot.job.status), timeoutMs };
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  let reference = positionals[0] ?? "";
  if (!reference && options.wait) {
    reference = resolveOnlyActiveJob(cwd, "/claude-status --wait", { env: process.env }).job?.id ?? "";
  }
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, { timeoutMs: options["timeout-ms"], pollIntervalMs: options["poll-interval-ms"] })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputCommandResult(report, renderStatusReport(report), options.json);
}

async function waitForResultJob(cwd, reference, waitBudgetMs) {
  const { job } = resolveWaitableResultJob(cwd, reference);
  const deadline = Date.now() + waitBudgetMs;
  let current = job;
  while (isActiveJobStatus(current.status) && Date.now() < deadline) {
    await sleep(Math.min(RESULT_WAIT_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
    // Reconciles stale jobs, so a worker that died is reported as failed instead of waited on.
    current = buildSingleJobSnapshot(cwd, job.id).job;
  }
  return current;
}

async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "wait-budget-ms"],
    booleanOptions: ["json", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  let reference = positionals[0] ?? "";
  if (options.wait) {
    const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
    const waited = await waitForResultJob(cwd, reference, waitBudgetMs);
    if (isActiveJobStatus(waited.status)) {
      const payload = { jobId: waited.id, status: waited.status, stillRunning: true, title: waited.title, summary: waited.summary, waitBudgetMs, logFile: waited.logFile };
      outputCommandResult(payload, renderStillRunning(payload), options.json);
      return;
    }
    reference = waited.id;
  }
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  outputCommandResult({ job, storedJob }, renderStoredJobResult(job, storedJob), options.json);
}

function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });

  const cwd = resolveCommandCwd(options);
  const { workspaceRoot, job } = resolveCancelableJob(cwd, positionals[0] ?? "", { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};

  // Stop the worker first so it cannot record a late "failed" result, then make sure the claude
  // process group is gone even if the worker never got to forward the signal.
  terminateProcessTree(job.pid ?? Number.NaN);
  const claudePid = Number(existing.claudePid ?? job.claudePid ?? Number.NaN);
  const claudeStop = terminateClaudeProcessTree(claudePid);
  if (claudeStop.attempted) {
    appendLogLine(
      job.logFile,
      claudeStop.delivered
        ? `Stopped claude process group ${claudePid}${claudeStop.escalated ? " (escalated to SIGKILL)" : ""}.`
        : `claude process group ${claudePid} had already exited.`
    );
  }
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const patch = { status: "cancelled", phase: "cancelled", pid: null, claudePid: null, completedAt, errorMessage: "Cancelled by user." };
  writeJobFile(workspaceRoot, job.id, { ...existing, ...job, ...patch, cancelledAt: completedAt });
  upsertJob(workspaceRoot, { id: job.id, ...patch });

  const payload = { jobId: job.id, status: "cancelled", title: job.title, claudeStopAttempted: Boolean(claudeStop.attempted), claudeStopped: Boolean(claudeStop.delivered) };
  outputCommandResult(payload, renderCancelReport({ ...job, ...patch }), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return;
  }
  // These commands take no free text, so `--help` anywhere is a help request.
  if (["setup", "status", "result", "cancel"].includes(subcommand) && normalizeArgv(argv).some((token) => token === "--help" || token === "-h")) {
    printUsage(subcommand);
    return;
  }

  switch (subcommand) {
    case "setup":
      handleSetup(argv);
      break;
    case "review":
      await handleReviewCommand(argv, "Review");
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, "Adversarial Review");
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "cancel":
      handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
