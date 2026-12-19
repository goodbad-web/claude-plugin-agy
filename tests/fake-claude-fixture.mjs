import fs from "node:fs";
import path from "node:path";

/**
 * Writes a fake `claude` executable that speaks the stream-json output of `claude -p`.
 *
 * Behaviors, chosen with FAKE_CLAUDE_BEHAVIOR:
 * - `review` (default): reads a file, then returns `structured_output` with one finding.
 * - `text-json`: returns the review JSON as the result text, with no `structured_output`.
 * - `invalid`: returns plain text that is not JSON.
 * - `quota`: fails with a usage-limit error (api_error_status 429).
 * - `auth`: fails as when not signed in.
 * - `crash`: writes to stderr and exits 2 without a result event.
 * - `slow`: emits init, then waits FAKE_CLAUDE_DELAY_MS (default 30 s) before answering.
 * - `denied`: reports a refused Read outside the repository, then answers.
 * - `wrong-shape`: returns `structured_output` whose verdict is not one the schema allows.
 * - `retries`: ends with subtype `error_max_structured_output_retries`, `is_error: false`, exit 0.
 * - `fail-json`: exits 1 after a final message that is valid review JSON.
 *
 * Every run appends `{ argv, env, stdin, cwd }` as one JSON line to FAKE_CLAUDE_RECORD, if set.
 * `--version` and `auth status` answer without recording.
 */
export function writeFakeClaude(directory) {
  const file = path.join(directory, "claude");
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("9.9.9 (Claude Code)\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const method = process.env.FAKE_CLAUDE_AUTH_METHOD ?? "claude.ai";
  process.stdout.write(JSON.stringify(method === "none" ? { loggedIn: false } : { loggedIn: true, authMethod: method }) + "\\n");
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => run());

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\\n");
}

const review = {
  verdict: "needs-attention",
  summary: "Fake review summary.",
  findings: [
    {
      severity: "high",
      title: "Fake finding",
      body: "Something is wrong.",
      file: "src/app.js",
      line_start: 2,
      line_end: 3,
      confidence: 0.8,
      recommendation: "Fix it."
    }
  ],
  next_steps: ["Fix the fake finding."]
};

function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function result(fields) {
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    session_id: "fake-session",
    usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 20 },
    permission_denials: [],
    ...fields
  });
}

function run() {
  if (process.env.FAKE_CLAUDE_RECORD) {
    const env = {};
    for (const key of Object.keys(process.env)) {
      if (/^(ANTHROPIC_|CLAUDECODE|CLAUDE_CODE_)/.test(key)) {
        env[key] = process.env[key];
      }
    }
    fs.appendFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ argv: args, env, stdin, cwd: process.cwd(), pid: process.pid }) + "\\n");
  }
  const behavior = process.env.FAKE_CLAUDE_BEHAVIOR ?? "review";
  if (behavior === "crash") {
    process.stderr.write("fake claude crashed\\n");
    process.exit(2);
  }
  emit({ type: "system", subtype: "init", model: argValue("--model") === "opus" ? "claude-opus-fake" : argValue("--model"), session_id: "fake-session", tools: ["Glob", "Grep", "Read", "StructuredOutput"] });
  if (behavior === "quota") {
    result({ subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your session limit · resets 5pm" });
    process.exit(1);
  }
  if (behavior === "auth") {
    result({ is_error: true, result: "Not logged in · Please run /login" });
    process.exit(1);
  }
  if (behavior === "slow") {
    setTimeout(() => {
      result({ structured_output: review });
      process.exit(0);
    }, Number(process.env.FAKE_CLAUDE_DELAY_MS ?? 30000));
    return;
  }
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: process.cwd() + "/src/app.js" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
  if (behavior === "text-json") {
    result({ result: "\`\`\`json\\n" + JSON.stringify(review) + "\\n\`\`\`" });
  } else if (behavior === "invalid") {
    result({ result: "I could not produce JSON." });
  } else if (behavior === "wrong-shape") {
    result({ structured_output: { ...review, verdict: "maybe" } });
  } else if (behavior === "retries") {
    result({ subtype: "error_max_structured_output_retries", errors: ["Failed to provide valid structured output"] });
  } else if (behavior === "fail-json") {
    emit({ type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(review) }] } });
    process.stderr.write("fake claude failed late\\n");
    process.exit(1);
  } else if (behavior === "denied") {
    result({ structured_output: review, permission_denials: [{ tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "/etc/hosts" } }] });
  } else {
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "StructuredOutput", input: review }] } });
    result({ structured_output: review });
  }
  process.exit(0);
}
`, { mode: 0o755 });
  return file;
}
