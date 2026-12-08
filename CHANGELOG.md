# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/), and the
project uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Added
- 10-column schema v3 board support (`Type`, `Priority`, `Owner`, `Due`) alongside backwards-compatible 7-column boards, plus the `ops` kind (`templates/STATUS-ops.md`) and `loopboard migrate [--dry-run]`.
- Extended `## Items` metadata keys (`start`, `labels`, `epic`, `depends`, `points`, `ask`, `rec`, `mins`) and programmatic `## Items` updates.
- Expanded `loopboard thread` CLI: `update --json`, `bulk`, `sprint` (`show|start|add|remove|goal|size|end`), `meta`, `activity`, `today`, `tidy`, and auto-ID generation (`addrow <stream> auto ...`).
- Guard protection for `sprint_*` frontmatter keys so sprints change only through `loopboard thread sprint`.
- Live server SSE events (`GET /api/events`) with disk mtime change detection and token-checked `GET /api/activity`.
- Dashboard UI upgrades: 3-state light/dark/system theme switcher, SSE live reload with connection dot, Overview "Needs you" decision cards (`ask`/`rec`/`mins`, one-click "Yes, go"), `#today` right-to-left execution queue, `#activity` & `#<stream>/activity`, `#<stream>/timeline`, sprint banner & toggle, clickable stage stepper, and Command Palette (`Cmd/Ctrl+K`).

### Fixed
- Frontmatter parser now preserves `#` inside free-text values such as `summary` while still stripping inline comments on quoted values and enum keys.
- Calendar-safe `isIsoDate()` and UTC-based `daysSince()` prevent invalid calendar dates and timezone/DST drift.
- `kitFields()` strips wrapping triple-backtick code fences from kit fields; markdown tables handle escaped pipes (`\|`).
- `thread set` normalizes capitalized field names (preventing validation bypasses) and skips no-op writes; `add`, `resolve`, and `reopen` validate target row and comment IDs.
- `build --check` reports reserved `PROJECT` board rows and corrupt `THREAD.jsonl` lines; privacy test skips `.git` files in git worktrees.

## [0.1.0] - 2026-11-24

### Added
- Local dashboard over plain `STATUS.md` files: one file per workstream, a board with stages and status, an items
  detail page per row.
- Comment threads per row and per project, so a person can leave instructions for an agent and read its replies.
- `loopboard` CLI (short alias `lb`): `init`, `new`, `doctor`, `build`, `serve`, `open`, `service`, `thread`, `list`.
- Seven kinds: `app`, `pipeline`, `campaign`, `research`, `design`, `social`, `plan`.
- Guard hooks that keep Board rows and threads CLI-only and remind the agent to update `STATUS.md`.
- 21 skills in five role packs plus core: hub-setup, hub-work, hub-status, hub-standup, hub-weekly (core);
  dev-ticket, dev-release, dev-bug (developer); design-brief, design-review, design-handoff (designer);
  social-calendar, social-post, social-recap (social); plan-week, plan-today, plan-review (planner);
  seo-calendar, seo-article, seo-indexing, seo-weekly (SEO).
- Support for macOS, Windows and Linux; zero dependencies (Node 18 or newer).
- Skills catalog: a Skills page (`#skills`, `#skills/<name>`) and `loopboard skills [--role R] [--json]` listing plugin, project, user and
  extra-folder skills by role, with search, copy-ready commands and the full `SKILL.md`; config key `skills` (`user`, `dirs`).
- Docs: README, `docs/FORMAT.md`, CONTRIBUTING, AGENTS, `docs/PUBLISHING.md`.
