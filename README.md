<div align="center">

# `nlsh`

### AI 时代的原生终端进化 · 不换终端、不加前缀、不碰远端

**让每一个标准 macOS 终端与 SSH 会话，原位拥有真 Agent 级只读排障与自然语言命令行能力**

*The Native Terminal Evolution for the AI Era — Zero Bloat. Zero Prefix. Strictly Read-Only. 100% Local over SSH.*

<br />

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-2563EB?style=for-the-badge)](./LICENSE)
[![Platform: macOS](https://img.shields.io/badge/macOS-Native%20Terminal-111827?style=for-the-badge&logo=apple&logoColor=white)](./shell/init.zsh)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-16A34A?style=for-the-badge&logo=node.js&logoColor=white)](./package.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0%20npm%20%2F%200%20pip-059669?style=for-the-badge)](./package.json)
[![SSH: 100% Local](https://img.shields.io/badge/SSH-100%25%20Local%20%2F%20Zero%20Remote%20Touch-7C3AED?style=for-the-badge)](./src/ssh-pty.py)

<br />

**简体中文** · [English](./README.en.md)

</div>

<br />

> **克制的极致，才是真正的强大。**
>
> AI 时代的终端，不该是套壳浏览器、臃肿的聊天侧边栏，或替你擅自执行危险命令的黑盒。
> **`nlsh` 保留你最熟悉的标准终端外观与肌肉记忆**：合法命令 `< 2ms` 零感直通；遇到记不住参数或需要排障的场景，直接说人话按回车——它在后台用**物理级只读工具**自主查清真实上下文，把**唯一精确的单行命令**原地回填到输入行，静候你审阅后按下回车。

## 为什么选择 `nlsh`？

市面上大多数 AI 终端工具，往往逼你在“厚重套壳客户端”“每次敲特殊前缀”“无法在 SSH 生产机使用”和“模型瞎猜胡编参数”之间妥协。`nlsh` 从底层重新定义了 AI 与 Shell 的协作边界：

| 对比维度 | 传统终端 | 重型 AI 终端 / 聊天侧边栏 | **`nlsh`** |
| :--- | :--- | :--- | :--- |
| **终端形态** | 轻量原生，无 AI 能力 | 强绑定专属客户端、弹窗与侧边栏 | **100% 保持原生终端**（Terminal.app / Ghostty / iTerm2 / WezTerm / Kitty） |
| **触发方式** | 只能手写精确命令 | 需要记 `?`、`ai ` 前缀或切换聊天框 | **零前缀、零 PATH 污染，支持 `Enter` / `Tab` 智能双触发**（合法命令与命令前缀照常走原生补全/执行，自然语言自动接管） |
| **命令准确率** | 依赖个人记忆 | 缺乏实景上下文，常编造路径与参数 | **真 Agent 多轮只读探索**，先查真实文件/端口/进程/容器再出命令 |
| **SSH 生产环境** | 原生支持 | 多数失效，或要求远端装插件/改配置/开反向隧道 | **100% Mac 本机运行**，远端零修改、零注入、零落盘、免二次 2FA |
| **执行安全性** | 完全人工控制 | 部分工具支持自动执行，存在误删风险 | **物理级只读 + 永不自动执行**，单行原地回填，由人做最终确认 |
| **模型与成本** | 无 | 常绑定厂商订阅或单独配 API Key | **直接复用本机已登录的 4 家 CLI**（`agy` / `codex` / `opencode` / `pi`） |
| **架构轻量化** | 零依赖 | 动辄数百 MB 运行时 | **0 npm 依赖 · 0 Python 第三方依赖**，单一 `config.json` 热重载 |

## 真实使用体感

没有新界面需要学习，没有新命令需要记忆。你在原生 **Terminal.app** 里像往常一样敲键盘：

### 1. 合法命令：零感直通（`< 2ms`）

```console
$ git status -sb
## main
```

首词命中系统 `alias` / `function` / `builtin` / `reserved` 或 `PATH` 可执行文件时，`nlsh` 完全隐身，与普通 Zsh 毫无差别。

### 2. 本地排障：先查真相，再原地回填单行命令

```console
$ 帮我看看当前目录里哪个日志报了 9876 端口超时，给我一条看最后 20 行的命令
  … agy · gemini-helium (只读排查)
  … 只读: grep_files 9876

# 排查完成：淡字自动消失，精准命令原地回填到当前输入行，光标就位等你按回车
$ tail -n 20 logs/nginx/alpha-gateway-err.log█
```

### 3. SSH 生产服务器：远端零侵入，体验与本地完全一致

```console
$ ssh ubuntu@prod-gateway
ubuntu@prod-gateway:/etc/nginx$ 把反代 3000 端口的那个配置检查并重载一下
  … agy · gemini-helium (SSH 只读排查)
  … 只读: grep_files 3000

# 远端零文件落地、零脚本注入，通过本机 ControlMaster 复用的加密通道完成只读排查
ubuntu@prod-gateway:/etc/nginx$ sudo nginx -t && sudo systemctl reload nginx█
```

* **随时掌控**：对结果不满意？直接左右编辑修改，或按 `Ctrl+C` 随时中断排查与丢弃回填。
* **铁律不越界**：绝不自作主张替你执行命令，也绝不在排查阶段修改任何文件。

## 六大硬核设计

### 1. 原位无感交互（Zero-UI · Zero-Prefix · Zero-PATH Pollution）
不往 `PATH` 塞进任何新命令，不魔改终端外观。通过 Zsh ZLE `accept-line`（回车）与智能 `Tab`（`^I`）双钩子做毫秒级首词判定——合法命令与命令/路径前缀（如 `cd des<Tab>`、`git ch<Tab>`、`pyth<Tab>`）零感走原生终端执行或补全；自然语言按 **`Enter` 或 `Tab`** 均直接触发只读排查，并自动规避 `>` 重定向与 `|` 管道误触发。排查进度通过 ZLE `POSTDISPLAY` 以淡字流式展示在提示符下方，结束后自动消失，只留下干净的一行命令。

### 2. 真 Agent 多轮只读探索，拒绝“盲猜命令”
面对“上周那个报错日志”“占内存最高的 python”“反代 3000 的 nginx 配置”这类模糊描述，`nlsh` 不会把一句话直接丢给模型碰运气，而是驱动后端 CLI 自主多轮调用 **5 个物理级只读工具**，查清真实文件路径、监听端口、进程 PID、Docker 容器与系统服务状态后，收敛出唯一可直接运行的单行命令。

### 3. SSH 100% 本机零侵入架构
这是 `nlsh` 最核心的工程突破。面对不能随便装软件、不能改 `.bashrc`、甚至禁用了 `AllowTcpForwarding` 的生产服务器，`nlsh` 的 `ssh()` 封装在交互式登录时启动纯本机代理 [`src/ssh-pty.py`](./src/ssh-pty.py)（基于 macOS 自带 `/usr/bin/python3`，零外部依赖）：
* **原样连接远端**：直接调用 `/usr/bin/ssh -o ControlMaster=auto`，不附带任何远端初始化命令，不依赖 `-R` 反向端口转发。
* **本机内存 VT100 屏幕跟踪**：精准处理 UTF-8 / 中文宽字符、自动换行、触底滚动、OSC 7 / 窗口标题与 `cd` 路径变化，实时提取当前输入行与最近 24 行屏幕上下文。
* **TUI 与密码全自动透传**：检测到 alternate screen / 鼠标模式（`vim`、`less`、`htop`、`tmux`、`nano`）、无回显密码输入、`password:` / `passphrase` / `(yes/no)` 提示或交互式 REPL（`>>>`、`mysql>`、`sqlite>`）时自动全透明透传，**绝不拦截、绝不外泄密码**。
* **无感复用现有通道**：借助本机 `ControlMaster`（`BatchMode=yes`）复用已认证的加密连接执行远端只读排查（0 次重复输密码/2FA）；拿到命令后通过 `Ctrl-E` + `Ctrl-U` 清除原自然语言并键入单行命令（不附带回车），等待你手动确认。

### 4. 物理级安全纵深防御
* **零开放网络端口**：守护进程 `nlshd` 仅绑定权限为 `0600` 的本机 Unix Domain Socket（`/tmp/nlsh-$UID/nlshd.sock`），不监听任何 TCP 端口。
* **无任意 Shell 执行工具**：MCP 只暴露 5 个带 `readOnlyHint: true` 注解的只读工具——`nlsh_list_dir`、`nlsh_read_file`、`nlsh_find_files`、`nlsh_grep_files`，以及严格枚举 10 类白名单的 `nlsh_inspect_system`（`os_info`、`ports`、`processes`、`disk`、`docker_ps`、`docker_logs`、`services`、`service_status`、`which_tools`、`git_status`）。
* **参数防注入 + 输出防注入**：远端路径与参数经 POSIX 单引号转义（`shQuote`）与正则标识白名单校验；最终输出强制校验单行纯文本，拒绝多行文本与 ANSI/控制字符注入。

### 5. 复用 4 家现成 Agent CLI，各家独立硬只读沙箱
不重复造轮子、不自写脆弱的 Agent 循环，直接复用你本机已经登录的 4 家 CLI（`agy`、`codex`、`opencode`、`pi`），并为每一家量身定制了**不污染用户全局配置**的硬只读隔离方案。

### 6. 零第三方依赖 + 单文件热重载
全仓库 **0 npm 依赖、0 Python 第三方依赖**，代码清晰透明、可直接通读审计。只需维护一份独立配置文件 `config.json`，随时切换 CLI、模型或思维强度，**无需重启守护进程**，下一次回车即刻生效。

## 架构设计

```mermaid
flowchart LR
  subgraph MAC["macOS 本机（100% 执行与安全边界）"]
    TERM["标准终端<br/>Terminal.app / Ghostty / iTerm2"]
    LOCAL_HOOK["本地 Zsh ZLE<br/>accept-line 毫秒级判定"]
    PTY_PROXY["本机 SSH PTY 代理<br/>VT100 屏幕跟踪 · TUI/密码透传"]
    DAEMON["nlshd 守护进程<br/>仅监听 0600 Unix Socket"]
    MCP["零依赖只读 MCP / 扩展<br/>list · read · find · grep · inspect"]
    CLI["现成 Agent CLI（原生多轮循环）<br/>agy / codex / opencode / pi"]
    CFG[("config.json<br/>实时热加载")]

    TERM --> LOCAL_HOOK
    TERM --> PTY_PROXY
    LOCAL_HOOK -- "Unix Socket" --> DAEMON
    PTY_PROXY -- "Unix Socket" --> DAEMON
    CFG -.-> DAEMON
    DAEMON --> CLI
    CLI -- "物理级只读工具调用" --> MCP
    MCP --> DAEMON
  end

  subgraph REMOTE["SSH 远端主机（零修改 · 零注入 · 零落盘）"]
    SHELL["原生远端 Shell<br/>bash / zsh / fish / ash ..."]
    FS["远端文件与运行态<br/>仅经本机 ControlMaster 只读探查"]
  end

  PTY_PROXY <== "原生 /usr/bin/ssh" ==> SHELL
  DAEMON -. "只读白名单探查（复用 ControlMaster）" .-> FS
```

## 快速开始

### 环境要求

* **macOS**（Zsh + 系统自带 `/usr/bin/python3`、`/usr/bin/ssh`、`/usr/bin/curl`）
* **Node.js >= 18**（零第三方 npm 依赖）
* **本机已安装并登录以下 4 家 CLI 之一**：`agy`（默认）、`codex`、`opencode`、`pi`

### 30 秒一键安装

```bash
git clone https://github.com/GwenMaxineStacy/nlsh.git ~/projects/nlsh
bash ~/projects/nlsh/install.sh
source ~/.zshrc
```

> **安装过程 100% 透明可审计**：`install.sh` 不会在 `PATH` 中添加任何命令，只会做两件事：
> 1. 若 `~/projects/nlsh/config.json` 不存在，从 [`config.example.json`](./config.example.json) 复制一份。
> 2. 在 `~/.zshrc` 末尾幂等地追加一行 `source ~/projects/nlsh/shell/init.zsh`。

### 一键卸载

```bash
bash ~/projects/nlsh/install.sh --uninstall
# 如需彻底删除仓库目录：
rm -rf ~/projects/nlsh
```

### 临时控制开关（环境变量）

| 环境变量 | 作用 |
| :--- | :--- |
| `NLSH_DISABLE=1` | 在当前终端会话临时关闭本地自然语言拦截 |
| `NLSH_SSH_DISABLE=1` | 临时跳过本机 SSH PTY 代理（或直接执行 `command ssh ...`） |
| `NLSH_CONFIG=/path/to/config.json` | 临时指定其他路径的配置文件 |

## 配置与 4 家后端 CLI

所有设置收敛在唯一的 `~/projects/nlsh/config.json`（已默认加入 `.gitignore`，避免私有主机名或路径误提交）。**每次触发实时热读，修改后无需重启守护进程**。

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

### 4 家 CLI 硬只读沙箱适配一览

| CLI | 非交互调用与模型控制 | 物理级只读与隔离机制 |
| :--- | :--- | :--- |
| **`agy`** *(默认)* | `--print` · `--model` · `--effort` · `--json-schema` | 独立受控工作区插件加载只读 MCP + `--sandbox` + 会话级临时 `--settings` 禁写（不落盘）+ `PreToolUse` 禁写 Hook 双保险 |
| **`codex`** | `codex exec --ephemeral --ignore-user-config` · `-m` · `-c model_reasoning_effort=...` · `--output-schema` | macOS Seatbelt 原生 `-s read-only` 沙箱 + 动态 `-c mcp_servers.nlsh...` 注入只读 MCP（`readOnlyHint: true`，不修改 `~/.codex/config.toml`） |
| **`opencode`** | `opencode run` · `--model` · `--variant` | 通过进程级环境变量 `OPENCODE_CONFIG_CONTENT` 内联禁用 `edit`/`write`/`bash` 并注入只读 MCP（不修改用户全局配置） |
| **`pi`** | `pi --print --no-session` · `--model` · `--thinking` | 本地 `--tools read,grep,find,ls -e pi-ro-ext.mjs`；SSH 模式 `--no-tools -e pi-ro-ext.mjs`（完全移除本地工具，仅保留只读扩展） |

<details>
<summary><b>展开查看：4 家后端切换配置示例</b></summary>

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

<details>
<summary><b>展开查看：已知边界说明</b></summary>

1. **纯英文首词撞车**：中文自然语言几乎 100% 不会与系统命令名冲突；若输入纯英文且首词碰巧是系统合法命令（如 `find big files here`、`kill port 8080`），基于“匹配不到合法命令才触发”的零前缀原则，Shell 会将其视为普通命令直接放行。
2. **极少数特殊 SSH 设备**：如网络交换机或受限堡垒机禁用了多路复用或使用非常规行编辑，可将其主机名加入 `ssh_passthrough_hosts`，或临时使用 `command ssh ...`。

</details>

## 目录结构

```text
nlsh/
├── AGENTS.md                    # 面向 AI Coding Agent 的架构原则与约束说明
├── config.example.json          # 单一配置模板（安装后复制为被忽略的 config.json）
├── install.sh                   # 幂等安装 / 卸载脚本（零 PATH 污染）
├── shell/
│   └── init.zsh                 # 本机 Zsh ZLE 钩子 + 本机 PTY ssh() 封装
├── src/
│   ├── config.mjs               # 单配置实时热加载与 CLI 路径解析
│   ├── daemon.mjs               # 本机 0600 Unix Socket 守护进程 (nlshd)
│   ├── ro-tools.mjs             # 物理硬只读探索引擎（本机 & SSH ControlMaster）
│   ├── mcp-server.mjs           # 零依赖 stdio MCP 服务（含 readOnlyHint 注解）
│   ├── prompt.mjs               # 只读探索指令、JSON Schema 与单行安全清洗
│   ├── ssh-pty.py               # 100% 本机 SSH PTY 代理（VT100 屏幕 + 密码/TUI 防护）
│   └── adapters/                # agy / codex / opencode / pi 极薄硬只读适配器
└── tests/
    ├── test-core.mjs            # 单元测试：配置、清洗、防注入、MCP、Zsh 判定
    ├── test-e2e.mjs             # 端到端测试：守护进程 + MCP + 本机 SSH 会话
    ├── test-ssh-pty.py          # PTY 测试：VT100 中文换行、密码防护与真实回填
    └── test-live-cli.mjs        # 真实 agy / codex 多轮只读探索联调脚本
```

## 开发与测试

```bash
# 运行全部离线自动化测试（无需联网）
npm test

# 或分项运行：
node tests/test-core.mjs
node tests/test-e2e.mjs
python3 tests/test-ssh-pty.py

# 真实联网联调（需本机已登录 agy / codex）：
node tests/test-live-cli.mjs agy
node tests/test-live-cli.mjs codex
```

## License

Copyright (C) 2026 [GwenMaxineStacy](https://github.com/GwenMaxineStacy)

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License v3.0 (AGPL-3.0-only)** as published by the Free Software Foundation. See [LICENSE](./LICENSE) for the full license text.
