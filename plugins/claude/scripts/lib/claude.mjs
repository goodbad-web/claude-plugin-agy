import { spawn } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

import { binaryAvailable, runCommand, terminateProcessTree } from "./process.mjs";

export const DEFAULT_MODEL = "opus";
export const DEFAULT_EFFORT = "high";
export const VALID_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
// Review runs may only read and search inside the repository. `--restricted` confines these tools
// to the working directory, and `--permission-prompts none` denies anything else that would ask.
export const REVIEW_TOOLS = Object.freeze(["Read", "Grep", "Glob"]);
export const CLAUDE_BIN_ENV = "CLAUDE_AGY_CLAUDE_BIN";
export const TIMEOUT_ENV = "CLAUDE_AGY_TIMEOUT_MS";
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const TERMINATE_GRACE_MS = 3000;
const MAX_STDERR_BYTES = 64 * 1024;

export const CLAUDE_INSTALL_HINT = "Install Claude Code (https://claude.com/claude-code), or set CLAUDE_AGY_CLAUDE_BIN to the claude binary.";
export const CLAUDE_LOGIN_HINT = "Run `claude` in a terminal and sign in with /login using your Claude subscription (claude.ai).";

export function resolveClaudeBinary(env = process.env) {
  const configured = String(env[CLAUDE_BIN_ENV] ?? "").trim();
  return configured || "claude";
}

/**
 * The environment of the claude child. API keys and third-party provider switches are removed, so
 * the run always uses the claude.ai sign-in (the subscription) and never bills an API account.
 * Claude Code's own session markers are removed too: agy may itself run inside Claude Code, and a
 * nested claude would otherwise treat itself as part of that session.
 */
export function buildChildEnv(env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const child = {};
  for (const [key, value] of Object.entries(env)) {
    if (value == null) {
      continue;
    }
    if (key === "ANTHROPIC_API_KEY" || key === "ANTHROPIC_AUTH_TOKEN" || key === "ANTHROPIC_BASE_URL") {
      continue;
    }
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_")) {
      continue;
    }
    child[key] = value;
  }
  return child;
}

/** Checks a model name: a Claude Code alias (opus, sonnet, ...) or a full `claude-*` model name. */
export function normalizeModel(model) {
  const value = String(model ?? "").trim();
  if (!value) {
    return null;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/.test(value)) {
    throw new Error(`"${value}" is not a Claude model name. Use an alias such as opus or sonnet, or a full name such as claude-opus-5-5.`);
  }
  return value;
}

export function normalizeEffort(effort) {
  const value = String(effort ?? "").trim().toLowerCase();
  if (!value) {
    return null;
  }
  if (!VALID_EFFORTS.includes(value)) {
    throw new Error(`Unsupported effort "${effort}". Use one of: ${VALID_EFFORTS.join(", ")}.`);
  }
  return value;
}

export function buildClaudeArgs({ model, effort, jsonSchema }) {
  const args = [
    "-p",
    // No hooks, plugins, skills, CLAUDE.md, MCP servers, or custom agents from the user's setup:
    // the review must not trigger the user's own automation, such as a stop-time review gate.
    "--safe-mode",
    // No command-running tools, no settings files, and file tools confined to the repository.
    "--restricted",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools",
    REVIEW_TOOLS.join(","),
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--model",
    model,
    "--effort",
    effort,
    "--output-format",
    "stream-json",
    "--verbose"
  ];
  if (jsonSchema) {
    args.push("--json-schema", typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema));
  }
  return args;
}

export function getClaudeAvailability(env = process.env) {
  const bin = resolveClaudeBinary(env);
  const check = binaryAvailable(bin, ["--version"], { env: buildChildEnv(env) });
  return { bin, ...check };
}

export function ensureClaudeAvailable(env = process.env) {
  const availability = getClaudeAvailability(env);
  if (!availability.available) {
    throw Object.assign(new Error(`Claude Code is not available (${availability.detail}). ${CLAUDE_INSTALL_HINT}`), {
      failureKind: "unavailable"
    });
  }
  return availability;
}

/**
 * Reads `claude auth status`. `subscription` is true only for a claude.ai sign-in, which is what
 * this plugin needs: an API key sign-in would bill the API account instead.
 */
export function getClaudeAuthStatus(env = process.env) {
  const bin = resolveClaudeBinary(env);
  const result = runCommand(bin, ["auth", "status"], { env: buildChildEnv(env) });
  if (result.error) {
    return { verified: false, loggedIn: false, subscription: false, detail: result.error.message };
  }
  let status = null;
  try {
    status = JSON.parse(result.stdout);
  } catch {
    // Older versions print text.
  }
  if (!status || typeof status !== "object") {
    const text = `${result.stdout}\n${result.stderr}`.trim();
    return { verified: false, loggedIn: false, subscription: false, detail: text || `exit ${result.status}` };
  }
  const loggedIn = status.loggedIn === true;
  const subscription = loggedIn && status.authMethod === "claude.ai";
  const detail = !loggedIn
    ? `not signed in. ${CLAUDE_LOGIN_HINT}`
    : subscription
      ? `signed in with a Claude subscription (claude.ai)${status.loginExpiresAt ? `, until ${status.loginExpiresAt}` : ""}`
      : `signed in with ${status.authMethod ?? "an unknown method"}, not a Claude subscription. ${CLAUDE_LOGIN_HINT}`;
  return { verified: true, loggedIn, subscription, authMethod: status.authMethod ?? null, detail };
}

/**
 * Names the cause of a failed run in a form scripts can branch on.
 * @returns {"authentication" | "quota" | "capacity" | "model" | "timeout" | "unknown"}
 */
export function classifyClaudeError(text, apiErrorStatus = null) {
  const message = String(text ?? "");
  if (apiErrorStatus === 401 || apiErrorStatus === 403 || /not logged in|please run \/login|\/login|invalid api key|oauth token|authentication/i.test(message)) {
    return "authentication";
  }
  if (apiErrorStatus === 429 || /usage limit|hit your (?:\w+ )?limit|limit reached|rate limit|resets? (?:at|in)/i.test(message)) {
    return "quota";
  }
  if (apiErrorStatus === 529 || /overloaded|capacity|unavailable|529/i.test(message)) {
    return "capacity";
  }
  if (/model .*(not found|not available|invalid|unknown)|unknown model|invalid model|issue with the selected model/i.test(message)) {
    return "model";
  }
  return "unknown";
}

function describeToolUse(block) {
  const input = block?.input && typeof block.input === "object" ? block.input : {};
  switch (block?.name) {
    case "Read":
      return `Reading: ${input.file_path ?? "a file"}`;
    case "Grep":
      return `Searching: ${input.pattern ?? ""}${input.path ? ` in ${input.path}` : ""}`;
    case "Glob":
      return `Listing: ${input.pattern ?? ""}`;
    case "StructuredOutput":
      return "Writing the review result.";
    default:
      return `Running tool: ${block?.name ?? "unknown"}`;
  }
}

export function createStreamState() {
  return { model: null, sessionId: null, result: null, finalText: "", deniedTools: [], textParts: [] };
}

/** Applies one stream-json event to `state` and returns a progress line for it, or null. */
export function applyStreamEvent(state, event) {
  if (!event || typeof event !== "object") {
    return null;
  }
  if (event.type === "system" && event.subtype === "init") {
    state.model = typeof event.model === "string" ? event.model : state.model;
    state.sessionId = typeof event.session_id === "string" ? event.session_id : state.sessionId;
    return `Claude session ready (model ${state.model ?? "unknown"}).`;
  }
  if (event.type === "assistant" && Array.isArray(event.message?.content)) {
    const lines = [];
    for (const block of event.message.content) {
      if (block?.type === "tool_use") {
        lines.push(describeToolUse(block));
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        state.textParts.push(block.text);
      }
    }
    return lines.length > 0 ? lines.join("\n") : null;
  }
  if (event.type === "result") {
    state.result = event;
    if (Array.isArray(event.permission_denials)) {
      state.deniedTools = event.permission_denials.map((denial) => ({
        toolName: String(denial?.tool_name ?? "unknown"),
        input: denial?.tool_input ?? null
      }));
    }
    return event.is_error || event.subtype !== "success"
      ? `Claude run failed: ${describeResultFailure(event)}`
      : "Turn completed.";
  }
  return null;
}

/**
 * Why a `result` event is not a success: its text when claude flagged an error, else its subtype
 * (`error_max_turns`, `error_max_structured_output_retries`, ...) and any `errors` it lists.
 */
function describeResultFailure(result) {
  const errors = Array.isArray(result?.errors) ? result.errors.map((entry) => String(entry).trim()).filter(Boolean) : [];
  const text = typeof result?.result === "string" ? result.result.trim() : "";
  const subtype = typeof result?.subtype === "string" && result.subtype !== "success" ? result.subtype : "";
  const parts = [];
  if (result?.is_error && text) {
    parts.push(text);
  }
  if (subtype) {
    parts.push(`(${subtype})`);
  }
  parts.push(...errors);
  return parts.join(" ").trim() || (result?.is_error ? "error" : "");
}

function formatUsage(result) {
  const usage = result?.usage;
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const input = Number(usage.input_tokens ?? 0);
  const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(usage.cache_creation_input_tokens ?? 0);
  const output = Number(usage.output_tokens ?? 0);
  return {
    input_tokens: input + cacheRead + cacheWrite,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    total_tokens: input + cacheRead + cacheWrite + output
  };
}

function resolveTimeoutMs(value) {
  const raw = value ?? process.env[TIMEOUT_ENV];
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * Stops a claude process group: SIGTERM, then SIGKILL after a grace period if it is still there.
 * @returns {{ attempted: boolean, delivered: boolean, escalated?: boolean }}
 */
export function terminateClaudeProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, delivered: false };
  }
  const stop = terminateProcessTree(pid);
  if (!stop.delivered || process.platform === "win32") {
    return { attempted: stop.attempted, delivered: stop.delivered };
  }
  const graceMs = options.graceMs ?? TERMINATE_GRACE_MS;
  const deadline = Date.now() + graceMs;
  // A process that leads no group was signalled on its own: follow it, not a group.
  const target = stop.method === "process" ? pid : -pid;
  while (Date.now() < deadline) {
    try {
      process.kill(target, 0);
    } catch {
      return { attempted: true, delivered: true, escalated: false };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  try {
    process.kill(target, "SIGKILL");
    return { attempted: true, delivered: true, escalated: true };
  } catch {
    return { attempted: true, delivered: true, escalated: false };
  }
}

/**
 * Reads a JSON Schema file for `--json-schema`. claude's validator knows no 2020-12 meta-schema, so
 * the `$schema` key is dropped; the schema itself uses only keywords every draft shares.
 */
export function readJsonSchemaForClaude(schemaPath) {
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  delete schema.$schema;
  return JSON.stringify(schema);
}

/**
 * Runs one read-only claude turn in `cwd` and waits for it.
 *
 * @param {string} cwd
 * @param {{ prompt: string, model: string, effort: string, jsonSchemaPath?: string | null,
 *   onProgress?: ((event: unknown) => void) | null, timeoutMs?: number, env?: NodeJS.ProcessEnv }} options
 */
export function runClaudeTurn(cwd, options) {
  const env = options.env ?? process.env;
  const bin = resolveClaudeBinary(env);
  const jsonSchema = options.jsonSchemaPath ? readJsonSchemaForClaude(options.jsonSchemaPath) : null;
  const args = buildClaudeArgs({ model: options.model, effort: options.effort, jsonSchema });
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const progress = options.onProgress ?? (() => {});
  const state = createStreamState();

  progress({ message: `Starting Claude (${options.model}, effort ${options.effort}).`, phase: "starting" });

  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let pending = "";
    let timedOut = false;

    const child = spawn(bin, args, {
      cwd,
      env: buildChildEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
      // Leads its own process group, so cancel can stop claude and everything it started.
      detached: process.platform !== "win32",
      windowsHide: true
    });

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      process.off("SIGTERM", onParentSignal);
      process.off("SIGINT", onParentSignal);
      resolve(result);
    };

    const onParentSignal = () => {
      // The worker is being stopped: take claude down with it, then let the default exit happen.
      terminateClaudeProcessTree(child.pid ?? Number.NaN, { graceMs: 500 });
      process.exit(130);
    };
    process.once("SIGTERM", onParentSignal);
    process.once("SIGINT", onParentSignal);

    const timer = setTimeout(() => {
      timedOut = true;
      progress({ message: `Claude did not finish within ${Math.round(timeoutMs / 1000)} s; stopping it.` });
      // Not terminateClaudeProcessTree: its blocking wait would keep this process from reaping
      // claude, so the exited child would look alive and always be killed. Escalate on a timer.
      const pid = child.pid ?? Number.NaN;
      const stop = terminateProcessTree(pid);
      if (stop.delivered && process.platform !== "win32") {
        setTimeout(() => {
          try {
            process.kill(stop.method === "process-group" ? -pid : pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }, TERMINATE_GRACE_MS);
      }
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (error) => {
      const missing = /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT";
      finish({
        status: 1,
        model: state.model,
        sessionId: null,
        finalMessage: "",
        structuredOutput: null,
        deniedTools: [],
        usage: null,
        stderr,
        error: {
          kind: missing ? "unavailable" : "unknown",
          message: missing ? `Claude Code was not found (${bin}). ${CLAUDE_INSTALL_HINT}` : error.message
        }
      });
    });

    if (child.pid) {
      progress({ message: `Claude process started (pid ${child.pid}).`, childPid: child.pid, phase: "reviewing" });
    }

    // stdio is "pipe", so all three streams exist.
    const stdin = /** @type {import("node:stream").Writable} */ (child.stdin);
    const stdout = /** @type {import("node:stream").Readable} */ (child.stdout);
    const stderrStream = /** @type {import("node:stream").Readable} */ (child.stderr);

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    });

    stderrStream.setEncoding("utf8");
    stderrStream.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk;
      }
    });

    function handleLine(line) {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      const message = applyStreamEvent(state, event);
      if (message) {
        for (const part of message.split("\n")) {
          progress({ message: part, phase: event.type === "result" ? "finalizing" : undefined });
        }
      }
    }

    child.on("close", (code, signal) => {
      if (pending) {
        handleLine(pending);
        pending = "";
      }
      const result = state.result;
      const resultText = typeof result?.result === "string" ? result.result : "";
      const finalMessage = resultText || state.textParts.join("\n").trim();
      const usage = formatUsage(result);
      const base = {
        model: state.model,
        sessionId: state.sessionId,
        finalMessage,
        structuredOutput: result?.structured_output ?? null,
        deniedTools: state.deniedTools,
        usage,
        stderr: stderr.trim()
      };

      if (timedOut) {
        finish({ ...base, status: 1, error: { kind: "timeout", message: `Claude did not finish within ${Math.round(timeoutMs / 1000)} seconds.` } });
        return;
      }
      if (result && !result.is_error && result.subtype === "success") {
        finish({ ...base, status: 0, error: null });
        return;
      }
      const detail =
        (result ? describeResultFailure(result) : "") ||
        stderr.trim() ||
        (signal ? `claude was stopped by ${signal}.` : `claude exited with status ${code}.`);
      finish({
        ...base,
        status: code && code !== 0 ? code : 1,
        error: { kind: classifyClaudeError(detail, result?.api_error_status ?? null), message: detail.trim() }
      });
    });

    stdin.on("error", () => {
      // claude may exit before reading all of stdin; the close handler reports why.
    });
    stdin.end(options.prompt);
  });
}

/**
 * Picks the review JSON: claude's structured output when `--json-schema` produced one, else the
 * final message parsed as JSON.
 */
export function parseStructuredOutput(rawOutput, options = {}) {
  if (options.structuredOutput && typeof options.structuredOutput === "object") {
    return { parsed: options.structuredOutput, parseError: null, rawOutput: rawOutput ?? "" };
  }
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      parsed: null,
      parseError: options.failureMessage ?? "Claude returned no final message.",
      rawOutput: ""
    };
  }
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return { parsed: JSON.parse(unfenced), parseError: null, rawOutput: text };
  } catch (error) {
    return { parsed: null, parseError: error instanceof Error ? error.message : String(error), rawOutput: text };
  }
}
