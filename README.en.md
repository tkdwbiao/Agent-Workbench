<div align="center">

<img src="web/assets/logo.svg" width="72" height="72" alt="Agent Workbench logo" />

# Agent Workbench

**Local personas, project rules, and session management for coding agents.**

English · [日本語](README.ja.md) · [简体中文](README.md)

</div>

Agent Workbench extends agent-purge with session detection, editing, cleanup and restore from Codex Session Patcher. Persona configuration and existing session records remain separate.

## Quick Start

Requires **Node.js 20+**. Session operations also require **Python 3.9+**, using only the standard library. There are no npm runtime dependencies.

Run from this repository:

```bash
node bin/agent-workbench.mjs web
# Start without opening a window:
node bin/agent-workbench.mjs web --no-open
```

The default address is `http://127.0.0.1:7788`. Nothing is armed or cleaned automatically on first launch.

To install commands from the current source:

```bash
npm install -g .
agent-workbench web
```

The new package/command is `agent-workbench`; `agent-purge` remains an alias. Both use `~/.agent-purge/` and existing `AGENT_PURGE_*` variables. Repository URLs, release filenames, integration markers and `/purge` remain unchanged. npm updates are disabled until this project publishes the new name, preventing unrelated same-name packages from being used. This rename does not publish a new npm package; historical agent-purge releases do not necessarily contain this integration.

## Workspaces

| Workspace | Purpose |
|---|---|
| Console | Select global or per-tool personas, modes and integration channels |
| Personas | Create, edit and import Markdown personas |
| Sessions | Detect keywords, edit assistant replies, clear selected user text, AI rewrite, clean reasoning, preview and restore |
| Rule Files | Manage project/global blocks with Diff previews and original-byte recovery |
| Tests & Logs | Inspect tool capabilities, channel state and verification records |
| Settings | Theme, desktop behavior, WebDAV and all session keyword / AI / cleanup defaults |

## Session Management

Supports Codex and Claude Code JSONL and OpenCode SQLite. Only main sessions are listed; subagent files are not deleted. Real titles are shown when available, otherwise the full session ID.

Initially only today's and yesterday's metadata is loaded. Date groups are collapsed and scanned when expanded. Load older sessions explicitly before searching or scanning that range.

1. Open a session and select matching assistant replies, or manually add any reply from **All conversations**.
2. Enter replacement text, edit each reply, or generate AI rewrite drafts. Empty replacements clear text, not the message structure.
3. Optionally select individual user inputs to clear their text; attachments, tool results and subsequent replies remain.
4. Check the reasoning option, preview the Diff, then back up and apply.
5. Restore through the session backup list; restoring first saves the current version.

**Reasoning cleanup is on by default and affects the entire session**, regardless of selected replies. Its count refers to reasoning records or messages containing thinking, not ordinary dialogue turns. Turn it off for text-only edits.

Modification Preview contains matches and manually added items only. All conversations is collapsed by turn, newest first, with user → assistant ordering inside each turn. Full-text search covers the whole session; bodies are rendered only when expanded.

AI settings live under Settings → Session settings. Detection is local. Only connection tests and AI rewrites call the configured API; each rewrite sends the selected reply and up to five preceding user/assistant texts, not reasoning, tool results or the whole session. Generated text remains a draft until previewed and applied.

## Personas and Rules

```bash
agent-workbench ls
agent-workbench use <id>
agent-workbench mode append
agent-workbench use <id> --for codex
agent-workbench codex --mode append
agent-workbench status
```

Modes: `replace` (replace identity where supported), `strict` (replace text at the controllable entry), `append`, `off`. Integration channels: persistent `install`, PATH `shim`, in-session `slash` and `project` rules. Capabilities vary by host; persona support and session-format support are separate matrices.

See the [CLI reference](docs/reference/cli.md), [support matrix](docs/reference/support.md) and [session guide](docs/guide/sessions.md). Legacy commands in older guides remain valid aliases.

## Data and Recovery

- Data stays in `~/.agent-purge/`; override with `AGENT_PURGE_HOME`. No rename migration is required.
- Session settings: `session-settings.json`. Original Codex Session Patcher settings are imported from `~/.codex-patcher/config.json` without changing that file.
- Session backups: `session-backups/`. **Backups still contain original text**, including text cleared from the current session.
- API keys are not returned to the UI. Blank fields preserve the saved key; explicit clearing removes it.
- Preview tokens bind the version and edit choices. Reload after external changes; pause active generation before writes to reduce races.
- `AGENT_PURGE_PYTHON` selects a Python executable; `AGENT_PURGE_OPENCODE_DB` overrides the OpenCode database. Restart after environment changes.
- WebDAV backs up persona configuration, not session records. Session restore is local.

`agent-workbench pause` / `resume` controls persona injection. `clean` reverts managed integrations, not session edits. Uninstall the locally installed package with `npm uninstall -g agent-workbench` after `clean`; data remains unless explicitly removed with `self-uninstall --yes`.

## Development

```bash
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s test -p 'session_engine_test.py'
npm run check:repo
npm run build
npm run test:package
npm run docs:build
```

Tests write only to temporary homes; AI tests use local mocks. Restart the backend after changes. See [Contributing](CONTRIBUTING.md) and the [Chinese README](README.md) for the complete platform guide.

## Legal and Disclaimer

- **Authorized Use Only**: Comply with applicable laws and the terms of service of your host tools and model providers. Do not use for unauthorized access, data exfiltration, or illegal activities.
- **Assess Risks Before Use**: Prompt modifications alter model behavior and tool invocations. Always test in isolated environments and verify critical outputs.
- **Provided AS-IS**: Licensed under the [MIT License](LICENSE). Refer to [docs/LEGAL.md](docs/LEGAL.md) for full legal statements.

## License and Community

Licensed under the [MIT License](LICENSE). Full legal statements are in [docs/LEGAL.md](docs/LEGAL.md).

Special thanks to the [LINUX DO](https://linux.do) community and all contributors who report issues and enhance compatibility.
