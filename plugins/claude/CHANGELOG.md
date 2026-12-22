# Changelog

## Unreleased

- Support Claude Opus 5.6 and Claude Sonnet 5.6. The `opus` (default) and `sonnet` aliases use them with Claude Code 2.1.354 or later, and `claude-opus-5-6` and `claude-sonnet-5-6` work as full names. The default effort stays high.

## 0.1.0

- First release: `/claude-review`, `/claude-adversarial-review`, `/claude-status`, `/claude-result`, `/claude-cancel`, and `/claude-setup` skills for Antigravity CLI. Reviews run Claude Code (`claude -p`) read-only on the Claude subscription, with Opus at effort high by default.
