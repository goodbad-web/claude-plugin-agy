---
name: claude-setup
description: Check that Claude Code is installed and signed in with a Claude subscription for Claude reviews.
disable-model-invocation: true
---

# Claude setup check

Run this using the terminal:

```text
node <companion> setup
```

`<companion>` is `scripts/claude-companion.mjs` in this plugin: resolve `<skill-directory>/../../scripts/claude-companion.mjs`, where `<skill-directory>` is the directory of this SKILL.md, to an absolute path.

The check runs `claude --version` and `claude auth status` only; it sends no prompt. If it says Claude Code is not signed in with a subscription, tell the user to run `claude` in a terminal and sign in with `/login`. Do not sign in for them.

## Rules

- The companion runs the `claude` CLI (Claude Code), which bills the user's Claude subscription (claude.ai). It does not use agy's own Claude or Gemini models. Never change agy's model, model settings, or any agy or Claude Code configuration for this.
- Run the command only when the user invoked this skill. Do not run it in the background on your own, and do not start another one while it runs.
- Pass each option as its own argument and quote values. Never put code, file contents, or other untrusted text into the command line.
- Return the command's standard output to the user verbatim. Do not summarize, reorder, or translate it, and do not add your own findings.
- Do not edit files, stage, commit, or push because of the result. If the user wants fixes, they will ask separately.
- If the output reports a usage limit, a sign-in problem, or another failure, report it and stop. Do not retry, and do not switch authentication or models.
