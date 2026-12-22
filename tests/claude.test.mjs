import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  applyStreamEvent,
  buildChildEnv,
  buildClaudeArgs,
  classifyClaudeError,
  createStreamState,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  normalizeEffort,
  normalizeModel,
  parseStructuredOutput,
  readJsonSchemaForClaude,
  runClaudeTurn
} from "../plugins/claude/scripts/lib/claude.mjs";
import { writeFakeClaude } from "./fake-claude-fixture.mjs";
import { makeTempDir } from "./helpers.mjs";

const SCHEMA = path.resolve("plugins/claude/schemas/review-output.schema.json");

test("reviews default to opus at effort high", () => {
  assert.equal(DEFAULT_MODEL, "opus");
  assert.equal(DEFAULT_EFFORT, "high");
});

test("buildClaudeArgs runs claude read-only without the user's hooks, plugins, or sessions", () => {
  const args = buildClaudeArgs({ model: "opus", effort: "high", jsonSchema: "{}" });
  for (const flag of ["-p", "--safe-mode", "--restricted", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) {
    assert.ok(args.includes(flag), `${flag} missing`);
  }
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
  assert.equal(args[args.indexOf("--model") + 1], "opus");
  assert.equal(args[args.indexOf("--effort") + 1], "high");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--json-schema") + 1], "{}");
  // --bare skips the claude.ai sign-in, so the subscription would not be used.
  assert.ok(!args.includes("--bare"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("buildChildEnv removes API keys and Claude Code session markers but keeps the rest", () => {
  const env = buildChildEnv({
    HOME: "/home/me",
    USER: "me",
    PATH: "/bin",
    ANTHROPIC_API_KEY: "sk-test",
    ANTHROPIC_AUTH_TOKEN: "token",
    ANTHROPIC_BASE_URL: "https://proxy.example",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_AGY_TIMEOUT_MS: "5"
  });
  assert.deepEqual(env, { HOME: "/home/me", USER: "me", PATH: "/bin", CLAUDE_AGY_TIMEOUT_MS: "5" });
});

test("normalizeModel accepts aliases and full names and rejects anything else", () => {
  assert.equal(normalizeModel(" sonnet "), "sonnet");
  assert.equal(normalizeModel("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(normalizeModel("claude-sonnet-5-6"), "claude-sonnet-5-6");
  assert.equal(normalizeModel("opus[1m]"), "opus[1m]");
  assert.equal(normalizeModel(""), null);
  assert.equal(normalizeModel(undefined), null);
  assert.throws(() => normalizeModel("--dangerously-skip-permissions"), /not a Claude model name/);
  assert.throws(() => normalizeModel("a b"), /not a Claude model name/);
});

test("normalizeEffort accepts claude's levels only", () => {
  assert.equal(normalizeEffort("XHIGH"), "xhigh");
  assert.equal(normalizeEffort(""), null);
  assert.throws(() => normalizeEffort("extreme"), /Unsupported effort/);
});

test("classifyClaudeError names quota, sign-in, capacity, and model failures", () => {
  assert.equal(classifyClaudeError("You've hit your session limit · resets 5pm"), "quota");
  assert.equal(classifyClaudeError("anything", 429), "quota");
  assert.equal(classifyClaudeError("Not logged in · Please run /login"), "authentication");
  assert.equal(classifyClaudeError("anything", 401), "authentication");
  assert.equal(classifyClaudeError("Overloaded"), "capacity");
  assert.equal(classifyClaudeError("There's an issue with the selected model (foo)"), "model");
  assert.equal(classifyClaudeError("boom"), "unknown");
});

test("readJsonSchemaForClaude drops the $schema key claude cannot resolve", () => {
  const schema = JSON.parse(readJsonSchemaForClaude(SCHEMA));
  assert.equal(schema.$schema, undefined);
  assert.equal(schema.type, "object");
  assert.ok(schema.required.includes("findings"));
});

test("applyStreamEvent reports tool use and keeps the result", () => {
  const state = createStreamState();
  assert.match(applyStreamEvent(state, { type: "system", subtype: "init", model: "claude-opus-5-6" }), /claude-opus-5-6/);
  assert.equal(
    applyStreamEvent(state, { type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "TODO", path: "src" } }] } }),
    "Searching: TODO in src"
  );
  assert.equal(applyStreamEvent(state, { type: "rate_limit_event" }), null);
  applyStreamEvent(state, {
    type: "result",
    subtype: "success",
    is_error: false,
    permission_denials: [{ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } }]
  });
  assert.equal(state.result.subtype, "success");
  assert.deepEqual(state.deniedTools, [{ toolName: "Read", input: { file_path: "/etc/hosts" } }]);
});

test("parseStructuredOutput prefers structured output and falls back to fenced JSON text", () => {
  assert.deepEqual(parseStructuredOutput("", { structuredOutput: { verdict: "approve" } }).parsed, { verdict: "approve" });
  assert.deepEqual(parseStructuredOutput('```json\n{"a":1}\n```').parsed, { a: 1 });
  assert.match(parseStructuredOutput("not json").parseError, /JSON/);
  assert.equal(parseStructuredOutput("", { failureMessage: "failed" }).parseError, "failed");
});

function fakeEnv(behavior, extra = {}) {
  const bin = makeTempDir();
  const record = path.join(bin, "record.ndjson");
  return {
    record,
    env: {
      ...process.env,
      CLAUDE_AGY_CLAUDE_BIN: writeFakeClaude(bin),
      FAKE_CLAUDE_BEHAVIOR: behavior,
      FAKE_CLAUDE_RECORD: record,
      ANTHROPIC_API_KEY: "sk-should-not-pass",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      ...extra
    }
  };
}

test("runClaudeTurn sends the prompt on stdin, strips API keys, and returns structured output", async () => {
  const cwd = makeTempDir();
  const { env, record } = fakeEnv("review");
  const progress = [];
  const result = await runClaudeTurn(cwd, {
    prompt: "review this",
    model: "opus",
    effort: "high",
    jsonSchemaPath: SCHEMA,
    onProgress: (event) => progress.push(event),
    env
  });
  assert.equal(result.status, 0);
  assert.equal(result.error, null);
  assert.equal(result.model, "claude-opus-fake");
  assert.equal(result.structuredOutput.verdict, "needs-attention");
  assert.deepEqual(result.usage, { input_tokens: 150, cache_read_tokens: 50, output_tokens: 20, total_tokens: 170 });
  assert.ok(progress.some((event) => Number.isInteger(event.childPid)));
  assert.ok(progress.some((event) => /^Reading: /.test(event.message)));

  const [call] = fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(call.stdin, "review this");
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(cwd));
  assert.deepEqual(call.env, {});
  assert.ok(call.argv.includes("--safe-mode"));
});

test("runClaudeTurn reports a usage limit as quota", async () => {
  const { env } = fakeEnv("quota");
  const result = await runClaudeTurn(makeTempDir(), { prompt: "x", model: "opus", effort: "high", env });
  assert.equal(result.status, 1);
  assert.equal(result.error.kind, "quota");
  assert.match(result.error.message, /session limit/);
});

test("runClaudeTurn reports a missing sign-in as authentication", async () => {
  const { env } = fakeEnv("auth");
  const result = await runClaudeTurn(makeTempDir(), { prompt: "x", model: "opus", effort: "high", env });
  assert.equal(result.error.kind, "authentication");
});

test("runClaudeTurn reports a crash with its stderr", async () => {
  const { env } = fakeEnv("crash");
  const result = await runClaudeTurn(makeTempDir(), { prompt: "x", model: "opus", effort: "high", env });
  assert.equal(result.status, 2);
  assert.match(result.error.message, /fake claude crashed/);
});

test("runClaudeTurn reports a missing binary as unavailable", async () => {
  const result = await runClaudeTurn(makeTempDir(), {
    prompt: "x",
    model: "opus",
    effort: "high",
    env: { ...process.env, CLAUDE_AGY_CLAUDE_BIN: path.join(makeTempDir(), "missing-claude") }
  });
  assert.equal(result.error.kind, "unavailable");
});

test("runClaudeTurn stops claude at the timeout", async () => {
  const { env } = fakeEnv("slow");
  const started = Date.now();
  const result = await runClaudeTurn(makeTempDir(), { prompt: "x", model: "opus", effort: "high", env, timeoutMs: 500 });
  assert.equal(result.error.kind, "timeout");
  assert.ok(Date.now() - started < 10000);
});
