<div align="center">

# `nlsh`

**标准 macOS 终端的无感自然语言命令行助手 · 本地与 SSH 远端 100% 本机运行**

*Zero-prefix, strictly read-only, agentic natural-language-to-command for macOS terminals & SSH — 100% local, zero remote injection.*

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](./LICENSE)
[![Platform: macOS](https://img.shields.io/badge/Platform-macOS-000000.svg?logo=apple&logoColor=white)](#环境要求)
[![Runtime: Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg?logo=node.js&logoColor=white)](#环境要求)
[![Dependencies: Zero](https://img.shields.io/badge/npm%20Dependencies-0-brightgreen.svg)](#架构设计)
[![SSH: 100% Local](https://img.shields.io/badge/SSH-100%25%20Local%20%2F%20Zero%20Remote%20Touch-informational.svg)](#ssh-零侵入机制)

[使用体感](#使用体感) · [核心特性](#核心特性) · [架构设计](#架构设计) · [快速安装](#快速安装) · [配置与后端](#配置与后端) · [安全与隐私](#安全与隐私) · [开发与测试](#开发与测试)

</div>

---

## 使用体感

没有聊天侧边栏，没有弹窗卡片，不需要敲 `?` 或 `ai ` 前缀，也不会在 `PATH` 里塞进任何新命令。你在原生 **Terminal.app**（或 Ghostty / iTerm2 / WezTerm / Kitty）里和平时完全一样地工作：

```console
# 1. 合法命令：零感直通（< 2ms），与普通终端毫无区别
$ git status -sb
## main

# 2. 模糊自然语言（本地或 SSH 远端都一样）：直接敲回车，不执行原句
$ 帮我看看当前目录里哪个日志报了 9876 端口超时，给我一条看最后 20 行的命令
  … agy · gemini-helium (只读排查)
  … 只读: grep_files 9876

# 3. 排查结束：淡字自动消失，精确单行命令原地回填到输入行，等你审阅后再按回车
$ tail -n 20 logs/nginx/alpha-gateway-err.log█
```

```console
# 4. 连上 SSH 远端服务器后，体验完全一致（远端零修改、零注入、无需装任何工具）
$ ssh ubuntu@prod-gateway
ubuntu@prod-gateway:/etc/nginx$ 把反代 3000 端口的那个配置检查并重载一下
  … agy · gemini-helium (SSH 只读排查)
  … 只读: grep_files 3000
ubuntu@prod-gateway:/etc/nginx$ sudo nginx -t && sudo systemctl reload nginx█
```

* 不满意？直接左右编辑，或按 `Ctrl+C` 随时中断排查 / 丢弃回填。
* 绝不自作主张替你执行命令，也绝不修改任何文件。

---

## 核心特性

| 设计维度 | `nlsh` 的实现方式 |
| :--- | :--- |
| **终端形态** | 保持 100% 标准终端外观，优先适配原生 **Terminal.app**，同样兼容 Ghostty / iTerm2 / WezTerm / Kitty。零聊天界面、零浮窗。 |
| **触发方式** | **无前缀、不往 `PATH` 新增任何命令**。在回车执行前校验首词：命中 alias / function / builtin / reserved / PATH 可执行文件即直接放行；匹配不到才自动转自然语言（同时避免误触发 `>` 重定向与 `\|` 管道）。 |
| **真 Agent 只读探索** | 面对模糊描述（“上周那个报错日志”“占内存最高的 python”“反代 3000 的 nginx 配置”），由后端 CLI 自主多轮调用**物理级只读工具**定位真实路径、PID、端口、容器与服务名，最终只输出**单行可执行命令**。 |
| **SSH 远端零侵入** | **100% 运行在 Mac 本机**：不向远端写任何文件、不改远端 `.bashrc`/`.zshrc`、不注入远端脚本、不依赖 `-R` 反向端口转发、不要求远端安装 CLI 或连外网。 |
| **复用 4 家 CLI** | 不自写 Agent 循环，直接复用你本机已登录的现成 CLI，仅适配 **`agy`**（默认）、**`codex`**、**`opencode`**、**`pi`** 四家。 |
| **极简热配置** | 唯一独立配置文件 `config.json`，随时切换 CLI、模型与思维强度，**无需重启**，下一次回车即刻生效。 |

---

## 架构设计

```mermaid
flowchart LR
  subgraph MAC["macOS 本机（100% 执行边界）"]
    TERM["标准终端<br/>Terminal.app / Ghostty / iTerm2"]
    LOCAL_HOOK["本地 Zsh ZLE<br/>accept-line 钩子"]
    PTY_PROXY["本机 SSH PTY 代理<br/>VT100 屏幕跟踪 · 密码/TUI 保护"]
    DAEMON["nlshd 守护进程<br/>仅监听 0600 Unix Socket"]
    MCP["只读 MCP / 扩展<br/>list · read · find · grep · inspect"]
    CLI["现成 Agent CLI（原生多轮循环）<br/>agy / codex / opencode / pi"]
    CFG[("config.json<br/>热加载")]

    TERM --> LOCAL_HOOK
    TERM --> PTY_PROXY
    LOCAL_HOOK -- "Unix Socket" --> DAEMON
    PTY_PROXY -- "Unix Socket" --> DAEMON
    CFG -.-> DAEMON
    DAEMON --> CLI
    CLI -- "只读工具调用" --> MCP
    MCP --> DAEMON
  end

  subgraph REMOTE["SSH 远端主机（零修改 · 零注入 · 零落盘）"]
    SHELL["原生远端 Shell<br/>bash / zsh / fish / ash ..."]
    FS["远端文件与运行态<br/>仅经本机 ControlMaster 只读查询"]
  end

  PTY_PROXY <== "原生 /usr/bin/ssh" ==> SHELL
  DAEMON -. "只读探查（ControlMaster 复用）" .-> FS
```

### SSH 零侵入机制

为了在不改动远端机器一丁点文件/配置的前提下依然实现“输入自然语言 → 只读查远端上下文 → 原地回填单行命令”，`shell/init.zsh` 里的同名 `ssh()` 函数会在**交互式 TTY 登录**时启动纯本机代理 [`src/ssh-pty.py`](./src/ssh-pty.py)（使用 macOS 自带 `/usr/bin/python3`，零外部依赖）：

1. **原样连接远端**：直接运行 `/usr/bin/ssh -o ControlMaster=auto -o ControlPath=...`，不附带任何远端登录命令，也不开启 `-R` 端口转发（即便远端配置了 `AllowTcpForwarding no` 也能正常使用）。
2. **本机内存 VT100 屏幕跟踪**：实时解析 UTF-8 / 中文宽字符、自动换行、触底滚动、OSC 7 / 窗口标题与 `cd` 路径变化，精准切出你当前在远端提示符上输入的整行内容，并顺带保留最近 24 行屏幕输出作为只读上下文。
3. **自动规避敏感与交互界面**：
   * 检测到 alternate screen / 鼠标模式（`vim`、`less`、`htop`、`tmux`、`nano`）→ 全透明透传。
   * 检测到无回显输入（屏幕编辑区为空）或 `password:` / `passphrase` / `(yes/no)` / REPL（`>>>`、`mysql>`、`sqlite>`）→ 全透明透传，**绝不拦截、绝不将密码发送给任何模型**。
4. **远端只读排查 + 原地单行回填**：通过本机 `ControlMaster` 复用的现有加密通道做严格白名单只读探索（0 次重复输密码/2FA）；拿到结果后向远端行编辑器发送 `Ctrl-E` + `Ctrl-U` 清除原自然语言，再键入最终单行命令（不附带回车），等待你确认后按回车执行。

---

## 环境要求

* **macOS**（Zsh + 系统自带 `/usr/bin/python3`、`/usr/bin/ssh`、`/usr/bin/curl`）
* **Node.js >= 18**（零第三方 npm 依赖）
* **至少安装并登录以下 4 家 CLI 之一**：`agy`（默认）、`codex`、`opencode`、`pi`

---

## 快速安装

### 一键安装

```bash
git clone https://github.com/GwenMaxineStacy/nlsh.git ~/projects/nlsh
bash ~/projects/nlsh/install.sh
source ~/.zshrc
```

> **透明可审计**：`install.sh` 不会在 `PATH` 中添加任何命令，只会：
> 1. 若 `~/projects/nlsh/config.json` 不存在，从 [`config.example.json`](./config.example.json) 复制一份。
> 2. 在 `~/.zshrc` 末尾幂等地追加一行 `source ~/projects/nlsh/shell/init.zsh`。

### 一键卸载

```bash
bash ~/projects/nlsh/install.sh --uninstall
# 如需彻底删除文件：
rm -rf ~/projects/nlsh
```

### 临时控制开关（环境变量）

| 环境变量 | 作用 |
| :--- | :--- |
| `NLSH_DISABLE=1` | 在当前终端会话临时关闭本地自然语言拦截 |
| `NLSH_SSH_DISABLE=1` | 临时跳过本机 SSH PTY 代理（或直接执行 `command ssh ...`） |
| `NLSH_CONFIG=/path/to/config.json` | 临时指定其他路径的配置文件 |

---

## 配置与后端

只维护一个独立配置文件 `~/projects/nlsh/config.json`（已默认加入 `.gitignore`，避免误将私有主机名或路径提交到 Git）。**每次触发实时热读，修改后无需重启守护进程**。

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

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `cli` | `"agy"` | 后端 CLI：`"agy"` \| `"codex"` \| `"opencode"` \| `"pi"` |
| `model` | `"gemini-helium"` | 目标模型 ID；留空 `""` 时使用所选 CLI 自身默认模型 |
| `effort` | `"medium"` | 思维强度：`"none"` \| `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` |
| `timeout_sec` | `45` | 单次只读探索超时时间（秒，范围 `5`–`300`） |
| `agy_use_shared_server` | `true` | 是否让 `agy` 复用本地共享 server 以降低启动延迟 |
| `ssh_passthrough_hosts` | `[]` | 直接透传原生 `ssh`、跳过 PTY 代理的主机匹配模式（支持 `*` 通配，如 `["switch-*", "bastion"]`） |
| `cli_paths` | 全空 | 可选，显式指定各 CLI 二进制绝对路径 |

### 4 家 CLI 硬只读适配一览

| CLI | 非交互与模型/思维强度 | 硬只读与探索机制 |
| :--- | :--- | :--- |
| **`agy`** *(默认)* | `--print` · `--model` · `--effort` · `--json-schema` | 独立受控工作区插件加载只读 MCP + `--sandbox` + 会话级临时 `--settings` 禁写（不落盘）+ `PreToolUse` 禁写 Hook 双保险 |
| **`codex`** | `codex exec --ephemeral --ignore-user-config` · `-m` · `-c model_reasoning_effort=...` · `--output-schema` | macOS Seatbelt 原生 `-s read-only` 沙箱 + 动态 `-c mcp_servers.nlsh...` 注入只读 MCP（`readOnlyHint: true`，不修改 `~/.codex/config.toml`） |
| **`opencode`** | `opencode run` · `--model` · `--variant` | 通过进程级环境变量 `OPENCODE_CONFIG_CONTENT` 内联禁用 `edit`/`write`/`bash` 并注入只读 MCP（不修改用户全局配置） |
| **`pi`** | `pi --print --no-session` · `--model` · `--thinking` | 本地 `--tools read,grep,find,ls -e pi-ro-ext.mjs`；SSH 模式 `--no-tools -e pi-ro-ext.mjs`（完全移除本地工具，仅保留只读扩展） |

<details>
<summary><b>点击展开：4 家后端切换配置示例</b></summary>

```jsonc
// 默认：agy + gemini-helium + medium
{ "cli": "agy", "model": "gemini-helium", "effort": "medium" }

// 切换到 codex（model 留空使用当前账号默认模型）
{ "cli": "codex", "model": "", "effort": "medium" }

// 切换到 opencode
{ "cli": "opencode", "model": "provider/model-name", "effort": "medium" }

// 切换到 pi
{ "cli": "pi", "model": "provider/model-name", "effort": "medium" }
```

</details>

---

## 安全与隐私

* **零开放网络端口**：守护进程 `nlshd` 仅绑定本机权限 `0600` 的 Unix Domain Socket（`/tmp/nlsh-$UID/nlshd.sock`），不监听任何 TCP 端口。
* **物理级工具只读**：只暴露 5 个只读工具（`nlsh_list_dir`、`nlsh_read_file`、`nlsh_find_files`、`nlsh_grep_files`、严格枚举白名单 `nlsh_inspect_system`），**不存在任意 shell 执行工具**；所有远端路径与参数经 POSIX 单引号转义与正则白名单校验，防止命令注入。
* **输出防注入校验**：拒绝多行文本与包含 ANSI/控制字符的输出，避免把非命令解释或终端转义注入到输入行。
* **密码零泄露**：SSH PTY 代理通过无回显检测与常见认证提示模式双保险识别密码/口令输入并直接透传。

<details>
<summary><b>已知边界说明</b></summary>

1. **纯英文首词撞车**：中文自然语言几乎 100% 不会与命令名冲突；若输入纯英文且首词碰巧是系统合法命令（如 `find big files here`、`kill port 8080`），基于“匹配不到合法命令才触发”的规则，Shell 会将其视为普通命令放行。
2. **极少数特殊 SSH 设备**：如网络交换机/受限堡垒机禁用了多路复用或使用非常规行编辑，可将其主机名加入 `ssh_passthrough_hosts`，或临时使用 `command ssh ...`。

</details>

---

## 目录结构

```text
nlsh/
├── config.example.json          # 单一配置模板（安装后复制为被忽略的 config.json）
├── install.sh                   # 安装 / 卸载脚本（不往 PATH 加命令）
├── shell/
│   └── init.zsh                 # 本机 Zsh ZLE 钩子 + 本机 PTY ssh() 包装
├── src/
│   ├── config.mjs               # 单配置热加载与 CLI 路径解析
│   ├── daemon.mjs               # 本机 Unix Socket 守护进程 (nlshd)
│   ├── ro-tools.mjs             # 物理硬只读探索引擎（本机 & SSH ControlMaster）
│   ├── mcp-server.mjs           # 零依赖 stdio MCP 服务（含 readOnlyHint 注解）
│   ├── prompt.mjs               # 只读探索指令、JSON Schema 与单行安全清洗
│   ├── ssh-pty.py               # 100% 本机 SSH PTY 代理（VT100 屏幕 + 密码/TUI 防护）
│   └── adapters/                # agy / codex / opencode / pi 极薄适配器
└── tests/
    ├── test-core.mjs            # 单测：配置、清洗、防注入、MCP、Zsh 判定
    ├── test-e2e.mjs             # 守护进程 + MCP + 本机 SSH 会话端到端测试
    ├── test-ssh-pty.py          # VT100 中文换行、密码防护与真实 PTY 回填测试
    └── test-live-cli.mjs        # 真实 agy / codex 多轮只读探索联调脚本
```

---

## 开发与测试

```bash
# 运行全部自动化测试（无需联网）
npm test

# 或分项运行：
node tests/test-core.mjs
node tests/test-e2e.mjs
python3 tests/test-ssh-pty.py

# 真实联网联调（需本机已登录 agy / codex）：
node tests/test-live-cli.mjs agy
node tests/test-live-cli.mjs codex
```

---

## License

Copyright (C) 2026 [GwenMaxineStacy](https://github.com/GwenMaxineStacy)

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License v3.0 (AGPL-3.0-only)** as published by the Free Software Foundation. See [LICENSE](./LICENSE) for the full license text.
