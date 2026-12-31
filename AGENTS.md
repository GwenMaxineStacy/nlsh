# AGENTS.md

Guidance for coding agents working in this repository (`nlsh`).

## Non-Negotiable Product Invariants

1. **Standard Terminal UX Only**: Keep the native macOS terminal look and behavior (Terminal.app first; compatible with Ghostty / iTerm2 / WezTerm / Kitty). Never add chat panels, modal popups, or persistent chat logs. Only transient dim single-line status during exploration, erased immediately upon completion.
2. **Zero Prefix & Zero `PATH` Pollution**: Never install standalone management CLI commands into `PATH`. Integration stays a single `source .../shell/init.zsh` line in `~/.zshrc`.
3. **Smart Dual Trigger (`Enter` + `Tab`)**:
   - Valid commands and shell syntax pass through with zero AI latency.
   - `Tab` MUST preserve native shell completion for valid commands, arguments, paths, and bare ASCII command prefixes (e.g., `cd des<Tab>`, `git ch<Tab>`, `pyth<Tab>`, `./inst<Tab>`).
   - Non-command natural language triggers read-only translation on **either `Enter` or `Tab`** before shell execution (so `>` redirections and `|` pipes never execute prematurely).
4. **Hard Read-Only Exploration + Single-Line Backfill**:
   - Never execute the user's target action or mutate files/services/processes.
   - Enforce read-only physically at the tool / sandbox / permission layer (never rely on prompt instructions alone).
   - Always sanitize and backfill strictly **one single-line shell command** (reject multi-line prose and ANSI/control chars) into the active prompt buffer, waiting for user confirmation (`Enter`).
5. **Reuse Existing CLIs Only (No Custom Agent Loop)**:
   - Support **only** these 4 backends: `agy` (default), `codex`, `opencode`, `pi`. Do **not** add Claude Code or build a custom LLM tool-calling loop.
6. **Single Hot-Reloaded Config**:
   - All runtime settings live in one `config.json` (gitignored; template is `config.example.json`), defaults: `cli: "agy"`, `model: "gemini-helium"`, `effort: "medium"`.
7. **100% Local Execution for SSH (Zero Remote Modification / Injection)**:
   - Never write temporary files, rcfiles, `ZDOTDIR`, or hooks onto remote SSH hosts.
   - Never inject login commands into `ssh` or depend on `-R` reverse port forwarding.
   - Remote SSH support stays strictly inside the local PTY proxy (`src/ssh-pty.py`) + local OpenSSH `ControlMaster` read-only queries.

## Architecture Map

- `shell/init.zsh`: Local Zsh ZLE hooks (`accept-line` + smart `^I` Tab) and `ssh()` wrapper launching `src/ssh-pty.py` for interactive TTY logins.
- `src/ssh-pty.py`: 100% local PTY proxy using macOS stdlib `/usr/bin/python3` (`VTScreen` UTF-8/CJK screen tracker, OSC 7/0 & `cd` CWD tracking, alt-screen/TUI/REPL/no-echo password guards, `Enter`/`Tab` interception, `\x05\x15` single-line backfill).
- `src/daemon.mjs`: Local `nlshd` daemon listening **only** on a `0600` Unix domain socket (`/tmp/nlsh-$UID/nlshd.sock`, zero TCP ports).
- `src/ro-tools.mjs` & `src/mcp-server.mjs`: Strictly read-only exploration engine (`nlsh_list_dir`, `nlsh_read_file`, `nlsh_find_files`, `nlsh_grep_files`, strict allowlisted `nlsh_inspect_system`) exposed over zero-dependency stdio MCP with `readOnlyHint: true`.
- `src/prompt.mjs`: Structured output schema (`{"command", "error"}`), read-only exploration instructions, and single-line sanitizer.
- `src/adapters/`: Thin adapters for `agy`, `codex`, `opencode`, `pi` (plus `pi-ro-ext.mjs`).
- `config.example.json` & `install.sh`: Packaging & idempotent installer/uninstaller.

## Security, Privacy & Licensing Rules

- **License**: GNU AGPL-3.0-only (`LICENSE`). Keep all code zero-dependency (Node.js >= 18 stdlib + macOS `/usr/bin/python3` stdlib).
- **No Arbitrary Shell Tool**: Never add a generic `run_command` / `ssh_exec` tool to `ro-tools.mjs`. Every probe must remain allowlisted with strict argument escaping (`shQuote` / `execFile` argv arrays).
- **Password Safety**: Never disable no-echo or password/passphrase prompt passthrough guards in `src/ssh-pty.py`.
- **Privacy**: Never commit `config.json`, local machine paths (`/Users/...`), personal emails, or real hostnames.

## Verification

Run all automated suites before committing:

```bash
node tests/test-core.mjs
node tests/test-e2e.mjs
python3 tests/test-ssh-pty.py
```

Optional live backend smoke tests (requires authenticated local CLIs + network):

```bash
node tests/test-live-cli.mjs agy
node tests/test-live-cli.mjs codex
```
