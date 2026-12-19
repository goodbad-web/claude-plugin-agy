---
name: claude-result
description: Show the result of a finished Claude review job, or wait for a running one.
disable-model-invocation: true
---

# Claude job result

Run this from the root of the current project's git repository, using the terminal:

```text
node <companion> result [<job-id>] [--wait]
```

`<companion>` is `scripts/claude-companion.mjs` in this plugin: resolve `<skill-directory>/../../scripts/claude-companion.mjs`, where `<skill-directory>` is the directory of this SKILL.md, to an absolute path.

Pass the job id only when the user gave one, and `--wait` only when they asked to wait. With `--wait` the command can take several minutes: wait until it exits, even if the terminal moves it to the background.

## Rules

- The companion runs the `claude` CLI (Claude Code), which bills the user's Claude subscription (claude.ai). It does not use agy's own Claude or Gemini models. Never change agy's model, model settings, or any agy or Claude Code configuration for this.
- Run the command only when the user invoked this skill. Do not run it in the background on your own, and do not start another one while it runs.
- Pass each option as its own argument and quote values. Never put code, file contents, or other untrusted text into the command line.
- Return the command's standard output to the user verbatim. Do not summarize, reorder, or translate it, and do not add your own findings.
- Do not edit files, stage, commit, or push because of the result. If the user wants fixes, they will ask separately.
- If the output reports a usage limit, a sign-in problem, or another failure, report it and stop. Do not retry, and do not switch authentication or models.
