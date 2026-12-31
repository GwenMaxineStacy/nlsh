<div align="center">

# `nlsh`

### The Native Terminal Evolution for the AI Era

**Zero Bloat · Zero Prefix · Strictly Read-Only · 100% Local over SSH**

*Give every standard macOS terminal and SSH session true agentic, read-only natural-language command generation—without switching terminals, adding prefixes, or touching remote servers.*

<br />

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-2563EB?style=for-the-badge)](./LICENSE)
[![Platform: macOS](https://img.shields.io/badge/macOS-Native%20Terminal-111827?style=for-the-badge&logo=apple&logoColor=white)](./shell/init.zsh)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-16A34A?style=for-the-badge&logo=node.js&logoColor=white)](./package.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0%20npm%20%2F%200%20pip-059669?style=for-the-badge)](./package.json)
[![SSH: 100% Local](https://img.shields.io/badge/SSH-100%25%20Local%20%2F%20Zero%20Remote%20Touch-7C3AED?style=for-the-badge)](./src/ssh-pty.py)

<br />

**English** · [简体中文](./README.md)

</div>

<br />

> **Restraint, pushed to its limit, is real power.**
>
> A terminal built for the AI era shouldn't be a bloated Electron wrapper, an intrusive chat sidebar, or a black box that runs destructive commands behind your back.
> **`nlsh` preserves your native terminal and muscle memory**: valid commands pass straight through in `< 2ms`; when you don't remember flags or need to investigate first, just type in plain language and press Enter—`nlsh` runs a **physically read-only agent loop** in the background to inspect real files, ports, processes, and services, then fills **one exact, ready-to-run command** right back into your prompt for you to review and execute.

## Why `nlsh`?

Most AI terminal tools force an uncomfortable trade-off between heavyweight proprietary apps, awkward command prefixes, broken SSH workflows, or blind one-shot guessing. `nlsh` rethinks the boundary between AI and your shell from first principles:

| Dimension | Traditional Terminal | Heavy AI Terminals / Chat Sidebars | **`nlsh`** |
| :--- | :--- | :--- | :--- |
| **Terminal UI** | Lightweight & native, no AI | Locked to a custom client, modals, and sidebars | **100% native terminal** (Terminal.app / Ghostty / iTerm2 / WezTerm / Kitty) |
| **Trigger UX** | Exact syntax only | Requires `?` / `ai ` prefixes or switching panes | **Zero prefix, zero PATH pollution, smart `Enter` / `Tab` dual trigger**—native completion & commands stay untouched; natural language triggers automatically |
| **Accuracy** | Depends on memory | Lacks live context; often hallucinates paths & flags | **True multi-turn read-only agent**—inspects real files, ports, processes & containers first |
| **SSH Production Hosts** | Native | Usually breaks, or requires remote installs / shell injection / reverse tunnels | **100% local on macOS**—zero remote files, zero script injection, zero extra 2FA |
| **Execution Safety** | Fully manual | Some tools auto-execute with destructive risk | **Physically read-only + never auto-executes**—fills a single line in place for human approval |
| **Models & Billing** | None | Often locked to vendor subscriptions or extra API keys | **Reuses your existing 4 local CLIs** (`agy` / `codex` / `opencode` / `pi`) |
| **Footprint** | Zero dependencies | Hundreds of MBs of runtime overhead | **0 npm dependencies · 0 third-party Python packages**, single hot-reloaded `config.json` |

## What It Feels Like

No new UI to learn. No new commands added to `PATH`. Just work in native **Terminal.app** as usual:

### 1. Valid Commands: Invisible Passthrough (`< 2ms`)

```console
$ git status -sb
## main
```

Whenever the first token matches a shell `alias`, `function`, `builtin`, `reserved` word, or executable in `PATH`, `nlsh` stays completely out of the way.

### 2. Local Troubleshooting: Inspect Reality First, Fill One Exact Line

```console
$ can you give me a command to view the last 20 lines of the log timing out on port 9876
  … agy · gemini-helium (只读排查)
  … 只读: grep_files 9876

# Done: faint status clears, exact single-line command replaces your prompt—waiting for Enter
$ tail -n 20 logs/nginx/alpha-gateway-err.log█
```

### 3. Production SSH: Zero Remote Footprint, Identical Experience

```console
$ ssh ubuntu@prod-gateway
ubuntu@prod-gateway:/etc/nginx$ can you check and reload the nginx config proxying port 3000
  … agy · gemini-helium (SSH 只读排查)
  … 只读: grep_files 3000

# Zero remote files or script injection; inspects over your existing local ControlMaster socket
ubuntu@prod-gateway:/etc/nginx$ sudo nginx -t && sudo systemctl reload nginx█
```

* **Always in control**: Edit the suggested command inline, or hit `Ctrl+C` at any time to cancel exploration or discard the line.
* **Hard boundary**: Never executes commands on your behalf, and never modifies a single file during exploration.

## Six Core Engineering Pillars

### 1. Native In-Place UX (Zero-UI · Zero-Prefix · Zero-PATH Pollution)
Nothing is added to `PATH`, and nothing alters your terminal chrome. Lightweight Zsh ZLE `accept-line` (`Enter`) and smart `Tab` (`^I`) hooks validate the buffer in milliseconds before execution: valid commands and command/path prefixes (`cd des<Tab>`, `git ch<Tab>`, `pyth<Tab>`) pass straight through to native execution or Tab completion, while natural language triggers read-only translation on **either `Enter` or `Tab`** (avoiding accidental `>` redirects and `|` pipes). Live read-only progress streams softly beneath your prompt via ZLE `POSTDISPLAY` and vanishes cleanly the moment the final command lands in place.

### 2. True Multi-Turn Read-Only Agent—No Blind Guessing
When you ask vague operational questions (*"the log that threw a 9876 timeout"*, *"the python process eating the most RAM"*, *"the nginx vhost proxying port 3000"*), `nlsh` doesn't blindly ask an LLM to guess. It drives your backend CLI across multiple turns using **5 physically read-only tools** to verify real file paths, open ports, PIDs, Docker containers, and systemd/launchd services before converging on one exact, runnable line.

### 3. 100% Local, Zero-Injection SSH Architecture
This is the centerpiece of `nlsh`. Production servers shouldn't require installing agents, touching `.bashrc`, or enabling `AllowTcpForwarding`. For interactive TTY logins, `nlsh`'s `ssh()` wrapper launches a pure-local proxy [`src/ssh-pty.py`](./src/ssh-pty.py) powered solely by macOS's built-in `/usr/bin/python3`:
* **Untouched SSH connection**: Invokes vanilla `/usr/bin/ssh -o ControlMaster=auto` with no remote init commands and no `-R` reverse port forwarding.
* **In-memory local VT100 screen tracking**: Accurately tracks UTF-8 / wide CJK characters, line wrapping, scrolling, OSC 7 / window titles, and `cd` directory changes, extracting your active prompt line plus the last 24 lines of screen context.
* **Automatic TUI & password bypass**: Detects alternate screen / mouse mode (`vim`, `less`, `htop`, `tmux`, `nano`), no-echo password entry, `password:` / `passphrase` / `(yes/no)` prompts, and interactive REPLs (`>>>`, `mysql>`, `sqlite>`) and switches to transparent passthrough—**never intercepting or leaking credentials**.
* **Seamless channel reuse**: Executes strictly whitelisted read-only remote queries over your existing `ControlMaster` socket (`BatchMode=yes`, zero repeated passwords or 2FA), then clears the natural-language line via `Ctrl-E` + `Ctrl-U` and types the single-line command without pressing Enter.

### 4. Defense-in-Depth Physical Security
* **Zero open network ports**: The local daemon `nlshd` binds strictly to a `0600` Unix Domain Socket (`/tmp/nlsh-$UID/nlshd.sock`)—no TCP listeners anywhere.
* **Zero arbitrary shell execution tools**: The MCP server exposes only 5 tools annotated with `readOnlyHint: true`: `nlsh_list_dir`, `nlsh_read_file`, `nlsh_find_files`, `nlsh_grep_files`, and a strictly enumerated 10-kind `nlsh_inspect_system` (`os_info`, `ports`, `processes`, `disk`, `docker_ps`, `docker_logs`, `services`, `service_status`, `which_tools`, `git_status`).
* **Input & output injection guards**: Every remote path and argument passes through POSIX single-quote escaping (`shQuote`) and strict identifier regex whitelisting; final model output is strictly sanitized to reject multi-line payloads and ANSI/control sequences.

### 5. Reuses Your 4 Existing Agent CLIs with Per-CLI Hard Read-Only Sandboxes
Instead of reinventing a fragile agent loop or asking for separate API keys, `nlsh` delegates to the CLI you already authenticate with (`agy`, `codex`, `opencode`, or `pi`), enforcing strict read-only isolation for each backend **without mutating your global CLI config**.

### 6. Zero Dependencies & Single-File Hot Reload
**0 npm dependencies and 0 third-party Python packages**—small enough to audit end-to-end in minutes. Switch CLIs, models, or reasoning effort anytime in a single `config.json`; changes hot-reload on the very next Enter with **no daemon restart required**.

## Architecture

```mermaid
flowchart LR
  subgraph MAC["macOS Local Host (100% Execution & Security Boundary)"]
    TERM["Standard Terminal<br/>Terminal.app / Ghostty / iTerm2"]
    LOCAL_HOOK["Local Zsh ZLE<br/>Millisecond accept-line Gate"]
    PTY_PROXY["Local SSH PTY Proxy<br/>VT100 Tracking · TUI & Password Bypass"]
    DAEMON["nlshd Daemon<br/>0600 Unix Socket Only"]
    MCP["Zero-Dep Read-Only MCP / Extension<br/>list · read · find · grep · inspect"]
    CLI["Existing Agent CLI (Native Multi-Turn Loop)<br/>agy / codex / opencode / pi"]
    CFG[("config.json<br/>Live Hot-Reload")]

    TERM --> LOCAL_HOOK
    TERM --> PTY_PROXY
    LOCAL_HOOK -- "Unix Socket" --> DAEMON
    PTY_PROXY -- "Unix Socket" --> DAEMON
    CFG -.-> DAEMON
    DAEMON --> CLI
    CLI -- "Read-Only Tool Calls" --> MCP
    MCP --> DAEMON
  end

  subgraph REMOTE["Remote SSH Host (Zero Changes · Zero Injection · Zero Files)"]
    SHELL["Native Remote Shell<br/>bash / zsh / fish / ash ..."]
    FS["Remote Files & Runtime State<br/>Whitelisted Read-Only via ControlMaster"]
  end

  PTY_PROXY <== "Vanilla /usr/bin/ssh" ==> SHELL
  DAEMON -. "Read-Only Inspection (ControlMaster Reuse)" .-> FS
```

## Quick Start

### Requirements

* **macOS** (Zsh + built-in `/usr/bin/python3`, `/usr/bin/ssh`, `/usr/bin/curl`)
* **Node.js >= 18** (zero third-party npm dependencies)
* **At least one of the 4 supported CLIs installed and signed in**: `agy` (default), `codex`, `opencode`, or `pi`

### 30-Second Install

```bash
git clone https://github.com/GwenMaxineStacy/nlsh.git ~/projects/nlsh
bash ~/projects/nlsh/install.sh
source ~/.zshrc
```

> **100% transparent & auditable**: `install.sh` adds zero commands to `PATH`. It only:
> 1. Copies [`config.example.json`](./config.example.json) to `~/projects/nlsh/config.json` if missing.
> 2. Idempotently appends one `source ~/projects/nlsh/shell/init.zsh` block to `~/.zshrc`.

### Uninstall

```bash
bash ~/projects/nlsh/install.sh --uninstall
# To remove the repository completely:
rm -rf ~/projects/nlsh
```

### Runtime Environment Toggles

| Environment Variable | Effect |
| :--- | :--- |
| `NLSH_DISABLE=1` | Temporarily disables local natural-language interception for the current session |
| `NLSH_SSH_DISABLE=1` | Temporarily bypasses the local SSH PTY proxy (or run `command ssh ...`) |
| `NLSH_CONFIG=/path/to/config.json` | Points `nlsh` to an alternate config file |

## Configuration & Supported Backends

Everything lives in a single gitignored file: `~/projects/nlsh/config.json`. **Hot-reloaded on every invocation—no restart needed.**

```json
{
  "cli": "agy",
  "model": "gemini-helium",
  "effort": "medium",
  "timeout_sec": 45,
  "agy_use_shared_server": true,
  "ssh_passthrough_hosts": [],
  "cli_paths": {
    "agy": "",
    "codex": "",
    "opencode": "",
    "pi": ""
  }
}
```

| Key | Default | Description |
| :--- | :--- | :--- |
| `cli` | `"agy"` | Backend CLI: `"agy"` \| `"codex"` \| `"opencode"` \| `"pi"` |
| `model` | `"gemini-helium"` | Target model ID; leave `""` to use the CLI's own default model |
| `effort` | `"medium"` | Reasoning effort: `"none"` \| `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` |
| `timeout_sec` | `45` | Max seconds per read-only exploration run (range `5`–`300`) |
| `agy_use_shared_server` | `true` | Reuse `agy`'s local shared server to minimize startup latency |
| `ssh_passthrough_hosts` | `[]` | Host patterns (supports `*` wildcards, e.g. `["switch-*", "bastion"]`) that bypass the PTY proxy |
| `cli_paths` | All `""` | Optional explicit absolute binary paths per CLI |

### Hard Read-Only Sandbox Matrix (4 CLIs)

| CLI | Non-Interactive & Model Flags | Physical Read-Only Isolation |
| :--- | :--- | :--- |
| **`agy`** *(default)* | `--print` · `--model` · `--effort` · `--json-schema` | Isolated workspace plugin loading read-only MCP + `--sandbox` + ephemeral in-memory `--settings` write-disable + `PreToolUse` write-blocking hook |
| **`codex`** | `codex exec --ephemeral --ignore-user-config` · `-m` · `-c model_reasoning_effort=...` · `--output-schema` | Native macOS Seatbelt `-s read-only` sandbox + dynamic `-c mcp_servers.nlsh...` read-only MCP injection (`readOnlyHint: true`; never touches `~/.codex/config.toml`) |
| **`opencode`** | `opencode run` · `--model` · `--variant` | Process-scoped `OPENCODE_CONFIG_CONTENT` inline-disabling `edit`/`write`/`bash` and injecting read-only MCP (never touches global config) |
| **`pi`** | `pi --print --no-session` · `--model` · `--thinking` | Local: `--tools read,grep,find,ls -e pi-ro-ext.mjs`; SSH: `--no-tools -e pi-ro-ext.mjs` (strips all local tools, exposing only the read-only extension) |

<details>
<summary><b>Expand: Backend Switching Examples</b></summary>

```jsonc
// Default: agy + gemini-helium + medium
{ "cli": "agy", "model": "gemini-helium", "effort": "medium" }

// Switch to codex (empty model uses your signed-in default)
{ "cli": "codex", "model": "", "effort": "medium" }

// Switch to opencode
{ "cli": "opencode", "model": "provider/model-name", "effort": "medium" }

// Switch to pi
{ "cli": "pi", "model": "provider/model-name", "effort": "medium" }
```

</details>

<details>
<summary><b>Expand: Known Boundaries</b></summary>

1. **English first-word collisions**: Because `nlsh` triggers only when the first token is *not* a valid command, an English sentence starting with an existing command name (e.g., `find big files here` or `kill port 8080`) will pass straight through to the shell. Starting with a non-command word (e.g., `please ...` or `can you ...`) avoids collisions cleanly.
2. **Non-standard SSH appliances**: Network switches or restricted jump hosts that disable multiplexing or use unusual line editors can be added to `ssh_passthrough_hosts`, or accessed directly via `command ssh ...`.

</details>

## Project Structure

```text
nlsh/
├── AGENTS.md                    # Architecture invariants and guardrails for AI coding agents
├── config.example.json          # Single config template (copied to gitignored config.json)
├── install.sh                   # Idempotent installer / uninstaller (zero PATH pollution)
├── shell/
│   └── init.zsh                 # Local Zsh ZLE hook + pure-local PTY ssh() wrapper
├── src/
│   ├── config.mjs               # Live hot-reload config & CLI path resolution
│   ├── daemon.mjs               # Local 0600 Unix Socket daemon (nlshd)
│   ├── ro-tools.mjs             # Physically read-only inspection engine (local & SSH ControlMaster)
│   ├── mcp-server.mjs           # Zero-dep stdio MCP server (with readOnlyHint annotations)
│   ├── prompt.mjs               # Read-only system prompt, JSON Schema & single-line sanitizer
│   ├── ssh-pty.py               # 100% local SSH PTY proxy (VT100 tracking + password/TUI bypass)
│   └── adapters/                # Thin hard-read-only adapters for agy / codex / opencode / pi
└── tests/
    ├── test-core.mjs            # Unit tests: config, sanitization, anti-injection, MCP, Zsh gating
    ├── test-e2e.mjs             # E2E tests: daemon + MCP + local SSH session
    ├── test-ssh-pty.py          # PTY tests: VT100 wide-char wrap, password bypass & live line fill
    └── test-live-cli.mjs        # Live multi-turn integration test for agy / codex
```

## Development & Testing

```bash
# Run the full offline test suite (no internet required)
npm test

# Or run individual suites:
node tests/test-core.mjs
node tests/test-e2e.mjs
python3 tests/test-ssh-pty.py

# Live CLI integration test (requires signed-in agy / codex):
node tests/test-live-cli.mjs agy
node tests/test-live-cli.mjs codex
```

## License

Copyright (C) 2026 [GwenMaxineStacy](https://github.com/GwenMaxineStacy)

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License v3.0 (AGPL-3.0-only)** as published by the Free Software Foundation. See [LICENSE](./LICENSE) for the full license text.
