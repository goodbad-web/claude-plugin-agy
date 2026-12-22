# claude-plugin-agy

`plugins/claude` is a plugin for Antigravity CLI (`agy`), not a Claude Code plugin. Its skills run in agy and call Claude Code (`claude -p`) for reviews.

## Commands

- All tests: `npm test`
- One test: `node --test --test-name-pattern='<name>' tests/<file>.test.mjs`
- Type check: `npm run build` (covers `plugins/claude/scripts` only, not `tests`)
- Plugin manifest and skills: `npm run validate` (needs `agy`)

Before calling a change done, run `npm test` and `npm run build`. Also run `npm run validate` when `plugin.json` or a `SKILL.md` changed.

## Conventions

- Test against the fake `claude` in `tests/fake-claude-fixture.mjs`; add a behavior there when needed. Running the real `claude` uses subscription quota.
- The `## Rules` section is identical in all six `plugins/claude/skills/*/SKILL.md`. Change it in all of them together.
- When the default model or effort changes, update `DEFAULT_MODEL` / `DEFAULT_EFFORT` in `plugins/claude/scripts/lib/claude.mjs`, the tests, `README.md`, `plugin.json`, and the two review `SKILL.md` files.
- For a release, set the same version in `package.json`, `package-lock.json`, and `plugins/claude/plugin.json`, and add an entry to `plugins/claude/CHANGELOG.md`.

## Gotchas

- agy runs an installed copy of the plugin, so edits here have no effect in agy until `agy plugin install "$PWD/plugins/claude"` is run again.
- `getConfig`, `setConfig`, `getDefaultModel`, and `setDefaultModel` in `plugins/claude/scripts/lib/state.mjs` are unused leftovers from gemini-plugin-cc. Model and effort are per run and never saved, so don't build on them.
