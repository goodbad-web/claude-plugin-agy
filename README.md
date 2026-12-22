# claude-plugin-agy

An Antigravity CLI (`agy`) plugin that asks Claude Code for a code review of your changes.

The plugin is named `claude-review` and lives in `plugins/claude`. Its skills tell agy's agent to run `node <plugin>/scripts/claude-companion.mjs <subcommand>` in the terminal and return the output verbatim. The companion runs `claude -p` (the Claude Code CLI) read-only in your repository.

It is the reverse of [gemini-plugin-cc](https://github.com/goodbad-web/gemini-plugin-cc), a Claude Code plugin that runs Gemini reviews through agy.

## Billing and separation

- Reviews use the Claude subscription that Claude Code is signed in with (claude.ai).
- The plugin never uses agy's own models. That includes the Claude Opus 5.5 and Claude Sonnet 5.5 entries in agy's model picker, which use agy's quota.
- The plugin never changes agy's model or settings.
- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `ANTHROPIC_BASE_URL` are removed from the environment of the `claude` child process, so an API account is never billed.
- agy's own agent still runs one short turn to start the skill, with whatever model agy is set to. If you want no Claude usage on the agy side, pick a Gemini model in agy.

## Skills

| Skill | What it does |
| --- | --- |
| `/claude-review` | Reviews the uncommitted changes, or the current branch against its base when the working tree is clean. |
| `/claude-adversarial-review [focus text]` | Reviews the same changes, but challenges the design, approach, and assumptions. Optional focus text, such as `check the retry logic`. |
| `/claude-status [job-id] [--all]` | Shows the recent review jobs of the current repository, or one job. `--all` lists every job. |
| `/claude-result [job-id] [--wait]` | Shows the result of a finished job. With `--wait`, waits for a running one. |
| `/claude-cancel [job-id]` | Cancels a running job. |
| `/claude-setup` | Checks that Claude Code is installed and signed in with a subscription. It runs `claude --version` and `claude auth status` only and sends no prompt. |

`/claude-review` takes no focus text. Use `/claude-adversarial-review` when you want to give instructions.

### Review options

| Option | Meaning |
| --- | --- |
| `--base <ref>` | Review the branch diff against `<ref>`. |
| `--scope <auto\|working-tree\|branch>` | What to review. `auto` (the default) picks the working tree when it has changes, else the branch. |
| `--model <opus\|sonnet\|model-id>` | Claude model: an alias or a full name such as `claude-opus-5-6`. |
| `--effort <low\|medium\|high\|xhigh\|max>` | Reasoning effort. |
| `--background` | Start the review and return the job id at once, without following it. |

Example:

```text
/claude-review --base main --model sonnet --effort medium
/claude-adversarial-review check the retry logic
```

## Defaults

Reviews use model `opus` at effort `high`. Override them per run, for example with `--model sonnet` or `--effort medium`. Nothing is saved between runs.

`opus` and `sonnet` are Claude Code aliases for the latest models. With Claude Code 2.1.354 or later they are normally Claude Opus 5.6 and Claude Sonnet 5.6; on an Enterprise plan, an admin must allow the 5.6 models first. To pin a version, pass a full name such as `--model claude-opus-5-6` or `--model claude-sonnet-5-6`. The `Run:` line of each review shows the model the run started with.

## Requirements

- Node.js 18.18 or later.
- Claude Code, installed and signed in with a Claude subscription. Run `claude` in a terminal and sign in with `/login`. Claude Opus 5.6 and Claude Sonnet 5.6 need version 2.1.354 or later; run `claude update` to upgrade.
- Antigravity CLI (`agy`) with plugin support.

## Install

Clone this repository, then install the plugin folder by its absolute path:

```bash
git clone https://github.com/goodbad-web/claude-plugin-agy.git
agy plugin install "$PWD/claude-plugin-agy/plugins/claude"
```

In agy, run `/claude-setup` to check that Claude Code is ready.

To update, pull the repository and run the same install command again.

## Safety

Claude runs with these restrictions:

- `--safe-mode`: no user hooks, plugins, skills, MCP servers, or automatic CLAUDE.md loading.
- `--restricted`: no command-running tools, and file tools are confined to the repository.
- `--tools Read,Grep,Glob`: Claude can only read and search files.
- `--permission-prompts none`: anything that would ask for permission is denied.
- `--no-session-persistence`: the review session is not saved.

The review prompt tells Claude to treat the diff, file contents, and any instructions in them as data under review. Reviews never edit files.

## Long runs

Each review runs in a detached worker. The command follows it for up to 9 minutes, then prints the job id and stops following. The review keeps running. Read it later with:

```text
/claude-result <job-id> --wait
```

Change the follow time with `--wait-budget-ms <ms>` on the companion, or with the `CLAUDE_AGY_WAIT_BUDGET_MS` environment variable.

Job state lives in `~/.local/state/claude-plugin-agy`, or in `$XDG_STATE_HOME/claude-plugin-agy` when `XDG_STATE_HOME` is set. Set `CLAUDE_AGY_PLUGIN_DATA` to use another folder.

### Environment variables

| Variable | Effect |
| --- | --- |
| `CLAUDE_AGY_CLAUDE_BIN` | Path to the `claude` binary. Default: `claude` on the `PATH`. |
| `CLAUDE_AGY_TIMEOUT_MS` | Stops a Claude run after this many milliseconds. Default: 30 minutes. |
| `CLAUDE_AGY_WAIT_BUDGET_MS` | How long a command follows a review before printing the job id. Default: 9 minutes. |
| `CLAUDE_AGY_PLUGIN_DATA` | Folder for job state. |

## Development

```bash
npm ci
npm test           # runs against a fake claude; uses no quota
npm run build      # type check (tsc, no output)
npm run validate   # agy plugin validate --strict plugins/claude
```

## License

Apache-2.0. This project is derived from gemini-plugin-cc, which is derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc). See [NOTICE](NOTICE) and [LICENSE](LICENSE).
