---
name: claude-adversarial-review
description: Run an adversarial Claude Code review that challenges the design and assumptions of the current changes, on the Claude subscription.
disable-model-invocation: true
---

# Claude adversarial review

Ask Claude Code for a read-only review that challenges the approach, design choices, and assumptions of the changes in the current git repository. The user may add focus text, such as "check the retry logic".

Run this from the root of the current project's git repository, using the terminal:

```text
node <companion> adversarial-review [--base <ref>] [--scope <auto|working-tree|branch>] [--model <opus|sonnet|model-id>] [--effort <low|medium|high|xhigh|max>] [--background] -- <focus text>
```

`<companion>` is `scripts/claude-companion.mjs` in this plugin: resolve `<skill-directory>/../../scripts/claude-companion.mjs`, where `<skill-directory>` is the directory of this SKILL.md, to an absolute path.

Add only the options the user gave after the skill name. Without `--model` and `--effort` the review uses Opus at effort high. Pass the user's focus text after `--` as a single quoted argument, exactly as they wrote it; leave out `--` and the text when there is none.

The command can take several minutes. Wait until it exits, even if the terminal moves it to the background. It follows the review for up to 9 minutes; if it then prints that the job is still running, return that text as it is.

Pass `--background` only when the user asked for a background review. The command then returns the job id at once; return that text as it is.

## Rules

- The companion runs the `claude` CLI (Claude Code), which bills the user's Claude subscription (claude.ai). It does not use agy's own Claude or Gemini models. Never change agy's model, model settings, or any agy or Claude Code configuration for this.
- Run the command only when the user invoked this skill. Do not run it in the background on your own, and do not start another one while it runs.
- Pass each option as its own argument and quote values. Never put code, file contents, or other untrusted text into the command line.
- Return the command's standard output to the user verbatim. Do not summarize, reorder, or translate it, and do not add your own findings.
- Do not edit files, stage, commit, or push because of the result. If the user wants fixes, they will ask separately.
- If the output reports a usage limit, a sign-in problem, or another failure, report it and stop. Do not retry, and do not switch authentication or models.
