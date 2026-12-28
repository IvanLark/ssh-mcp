# SSH MCP Server

> 一个基于 Model Context Protocol (MCP) 的 SSH 服务器，让 Claude Code、OpenCode、Codex、Cursor 等 LLM 客户端能够安全、持久地操作远程机器。

---

## 目录

1. [项目简介](#项目简介)
2. [核心特性](#核心特性)
3. [架构概览](#架构概览)
4. [安装与构建](#安装与构建)
5. [MCP 客户端配置](#mcp-客户端配置)
6. [快速开始](#快速开始)
7. [主机管理](#主机管理)
8. [会话管理](#会话管理)
9. [远程文件与搜索工具](#远程文件与搜索工具)
10. [文件传输](#文件传输)
11. [后台任务](#后台任务)
12. [认证方式](#认证方式)
13. [主机密钥校验](#主机密钥校验)
14. [超时、保活与重连](#超时保活与重连)
15. [环境变量](#环境变量)
16. [项目结构](#项目结构)
17. [测试](#测试)
18. [常见问题](#常见问题)
19. [安全注意事项](#安全注意事项)
20. [贡献与许可](#贡献与许可)

---

## 项目简介

`ssh-mcp` 让兼容 MCP 的客户端可以通过 SSH 控制远程机器。注册主机后，服务端会在同一个 MCP 进程内维护持久化的 Shell 会话，让目录、环境状态在多次命令之间保持，适合多步骤远程开发、部署和故障排查。

服务端使用 TypeScript 编写，基于官方 [@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk)。

---

## 核心特性

- **标准 MCP 工具**：通过 MCP 工具定义向客户端暴露全部能力。
- **进程内持久会话**：在**同一个 MCP 进程**中，多次 `exec` 共享同一个 Shell（保留 cwd 和 Shell 状态）；MCP 重启后会话会丢失。
- **远程文件工具**：基于 SFTP 的 `read-file`、`write-file`、`edit-file`、`list-dir`，让 Agent 无需使用 heredoc/sed 就能编辑远程代码。
- **远程搜索工具**：`glob`、`grep`（优先于 `exec` + find/rg）。
- **文件传输**：`upload` / `download`（本机 ↔ 远程，优先 rsync，否则 SFTP；下载前检查远程大小）。
- **持久化主机配置**：通过 `~/.ssh-mcp/hosts.json` 管理 SSH 目标。
- **主机密钥校验**：默认 `accept-new`（首次信任并固定密钥指纹，之后变化则拒绝），可通过 `SSH_MCP_HOST_KEY_POLICY` 调整。
- **多种认证方式**：支持密码、私钥和 SSH Agent（fallback）。
- **超时与清理保护**：空闲超时自动清理会话；有命令正在执行时不会按空闲处理；每条命令有独立超时。
- **交互命令防护**：拒绝 TUI、分页器、REPL、`passwd`、嵌套 `ssh`、`git -i` 等交互式命令；Shell 初始化时设置 `GIT_EDITOR=true`、`PAGER=cat`、`DEBIAN_FRONTEND=noninteractive`；检测密码或 yes/no 提示；可选提供无输出停滞提前中止。单条命令默认超时 **2 分钟**（最大 **10 分钟**）。
- **保活与自动重连**：SSH keepalive 减少静默断连；连接断开但会话 ID 还在时，下一次 `exec` 会自动重连（**尽量恢复 cwd；不恢复导出的环境变量、Shell 函数和后台任务**）。
- **后台任务**：`exec background=true` 会在远程主机上以脱离进程方式运行；由 `job` 工具管理（状态/日志/等待/终止/列表/清理），可跨 SSH 断连和 MCP 重启存活。远程任务目录/日志权限为 700/600；`job action=clean` 默认清理超过 7 天的任务。
- **大输出落盘**：输出超过 64KB 或 2000 行时，完整内容写入本机 `~/.ssh-mcp/outputs/*.log`，MCP 只返回摘要、首尾片段和文件路径，并自动清理旧日志。
- **结构化查询**：可以直接从 MCP 客户端查询当前会话和已保存的主机。

---

## 架构概览

```
MCP Client ─┬─> manage-host (list | add | edit | remove)
            │
            ├─> start-session ─┬─> PersistentSession (process memory only)
            │                  ├─> exec              (non-interactive shell ops)
            │                  ├─> read-file / write-file / edit-file / list-dir  (SFTP)
            │                  ├─> glob / grep         (remote search via rg/find)
            │                  ├─> upload / download   (local ↔ remote, rsync/SFTP)
            │                  └─> close-session / auto-timeout
            │
            ├─> job (status | logs | wait | kill | list | clean)
            │
            └─> list-sessions

持久化配置 → ~/.ssh-mcp/hosts.json
主机密钥固定值 → ~/.ssh-mcp/known_hosts.json
远端输出日志 → ~/.ssh-mcp/outputs/
后台任务元数据 → ~/.ssh-mcp/jobs/
```

每个活跃会话包含：

- 通过 [`ssh2`](https://www.npmjs.com/package/ssh2) 建立的 SSH 连接（带主机密钥校验）
- 用于 `exec` 的 Shell 通道（`conn.shell`，面向非交互命令）
- 用于文件工具的惰性 SFTP 通道
- 带 UUID 完成标记和停滞看门狗的命令输出缓冲
- 空闲计时器（默认 2 小时）

---

## 安装与构建

> **重要：本项目目前未发布到 npm。**
> npm 上的 `ssh-mcp` 同名包来自其他仓库，不是本项目；请不要通过 `npm install -g ssh-mcp` 或 `npx ssh-mcp` 安装本项目。请按下面的方式从源码构建。

环境要求：

- Node.js 18 及以上（推荐 20+）
- npm
- 本机 SSH 客户端；若想使用 `rsync` 加速传输，建议安装 `rsync`

从源码安装：

```bash
git clone https://github.com/IvanLark/ssh-mcp.git
cd ssh-mcp
npm install
npm run build
npm link
```

说明：

- `npm link` 会把当前仓库链接为一个全局可执行命令 `ssh-mcp`（实际入口是 `build/index.js`）。
- `npm install` 会自动执行 `prepare` 脚本触发构建；如果你修改了 `src/` 下的源码，需要重新执行 `npm run build`。
- 如果不想全局链接，也可以直接用 Node 启动：

```bash
node /绝对路径/ssh-mcp/build/index.js
```

- 验证构建产物可以正常运行：

```bash
npm run inspect
```

`inspect` 使用 MCP Inspector 打开本地服务器，方便调试。服务端是纯 stdio 协议，启动日志会输出到 stderr。

---

## MCP 客户端配置

配置前先确认命令能执行：

- 如果已经执行过 `npm link`，客户端里直接写 `ssh-mcp` 即可；
- 如果没有全局链接，使用下面这种方式：

```json
{
  "command": "/绝对路径/node",
  "args": ["/绝对路径/ssh-mcp/build/index.js"]
}
```

> **提示：** 图形界面客户端（如 Claude Desktop、Cursor）通常不会继承 shell 的 PATH，如果遇到找不到命令，建议把 `command` 写成 `node` 的绝对路径（可用 `which node` 查看），把 `args` 写成 `build/index.js` 的绝对路径。

### OpenCode

编辑 `~/.config/opencode/opencode.json`（OpenCode v2 使用 `mcp.servers`）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ssh-mcp": {
        "type": "local",
        "command": ["ssh-mcp"]
      }
    }
  }
}
```

如果未全局链接，把 `mcp.servers.ssh-mcp` 这一项改为：

```json
{
  "type": "local",
  "command": ["node", "/绝对路径/ssh-mcp/build/index.js"]
}
```

保存后重启 OpenCode。需要的话可以在 `environment` 中添加 `SSH_MCP_*` 环境变量。

### Codex

编辑 `~/.codex/config.toml`，添加：

```toml
[mcp_servers.ssh-mcp]
command = "ssh-mcp"
args = []
```

如果未全局链接：

```toml
[mcp_servers.ssh-mcp]
command = "node"
args = ["/绝对路径/ssh-mcp/build/index.js"]
```

也可以在表里通过 `env = { SSH_MCP_HOST_KEY_POLICY = "accept-new" }` 之类的写法配置环境变量。重启 Codex 后即可在 MCP 工具列表中看到 `ssh-mcp`。

### Claude Code

使用命令行添加：

```bash
claude mcp add ssh-mcp -- ssh-mcp
```

或者在项目根目录创建 `.mcp.json`：

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "ssh-mcp",
      "args": []
    }
  }
}
```

### Claude Desktop

编辑 `~/Library/Application Support/Claude/claude_desktop_config.json`（macOS）或对应平台的配置文件：

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "ssh-mcp",
      "args": []
    }
  }
}
```

如果 GUI 启动时找不到 `ssh-mcp` 或 `node`，请使用绝对路径：

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "/绝对路径/node",
      "args": ["/绝对路径/ssh-mcp/build/index.js"]
    }
  }
}
```

保存后完全退出并重启 Claude Desktop，然后可以在对话中调用 `manage-host`、`start-session` 等工具。

### Cursor

编辑 `~/.cursor/mcp.json`（全局）或项目里的 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "ssh-mcp",
      "args": []
    }
  }
}
```

保存后重新加载 Cursor，在 MCP 侧边栏中启用并查看 `ssh-mcp` 工具。

---

## 快速开始

配置好客户端后，在对话里按下面顺序调用工具：

1. **添加主机**

```json
{
  "action": "add",
  "host_id": "user@host.local",
  "host": "host.local",
  "port": 22,
  "username": "user",
  "keyPath": "~/.ssh/id_ed25519"
}
```

2. **启动会话**

```json
{
  "host_id": "user@host.local"
}
```

返回内容第一行就是 `session_id`，后续工具都传入它。

3. **执行命令 / 读写文件 / 搜索**

```json
{
  "session_id": "<session_id>",
  "command": "pwd && ls -la"
}
```

4. **关闭会话**

```json
{
  "sessionId": "<session_id>"
}
```

> 提示：`close-session` 为了兼容保留参数名 `sessionId`；其他大多数会话工具同时接受 `session_id` 和 `sessionId`。

---

## 主机管理

### 主机存储

- 主机保存在 `~/.ssh-mcp/hosts.json`，目录会自动创建，文件权限为 `600`。
- 文件格式：

```json
{
  "hosts": [
    {
      "id": "user@host.local",
      "host": "host.local",
      "port": 22,
      "username": "user",
      "password": "...",           // 可选
      "keyPath": "~/.ssh/id_ed25519" // 可选
    }
  ]
}
```

字段说明：

- `id`（string）：主机唯一标识，所有会话工具都用它引用主机。
- `host`（string）：主机名或 IP。
- `port`（number，默认 22）：SSH 端口。
- `username`（string）：SSH 用户名。
- `password`（可选 string）：密码认证（明文保存在 `hosts.json`）。
- `keyPath`（可选 string）：私钥路径，支持 `~` 展开。
- 如果 `password` 和 `keyPath` 都没有提供，会尝试使用本地 SSH Agent（`SSH_AUTH_SOCK`）。Agent forwarding 默认关闭，设置 `SSH_MCP_AGENT_FORWARD=1` 开启。

> 请通过 MCP 工具管理此文件，不要随意手工编辑。优先使用 `keyPath` 或 SSH Agent，密码会以明文保存在 JSON 中。

### manage-host

`manage-host` 是唯一的主机管理工具，通过 `action` 区分操作。

#### 列出主机

```json
{ "action": "list" }
```

返回每个主机一行：

```
id=user@host.local host=host.local:22 user=user auth=key
```

`auth` 可能为 `password`、`key` 或 `agent`，密码不会打印。

#### 添加主机

```json
{
  "action": "add",
  "host_id": "user@host.local",
  "host": "host.local",
  "port": 22,
  "username": "user",
  "password": "可选",
  "keyPath": "可选"
}
```

- `host_id`、`host`、`username` 必填，`port` 默认 22。
- 只保存配置，不会建立连接，下一步请调用 `start-session`。

#### 修改主机

```json
{
  "action": "edit",
  "host_id": "user@host.local",
  "port": 2222
}
```

- 部分更新，只传要修改的字段。
- 已建立的会话仍然使用旧凭据，需要先 `close-session` 再 `start-session` 才会使用新配置。

#### 删除主机

```json
{
  "action": "remove",
  "host_id": "user@host.local"
}
```

- 只从 `hosts.json` 删除配置，**不会关闭**已经存在的会话。

---

## 会话管理

### “持久会话”的含义

| 范围 | 行为 |
|------|------|
| 同一个 MCP 进程 | `session_id` 保持有效；Shell 的 cwd 和 Shell 本地状态会在多次 `exec` 之间保留 |
| MCP 客户端或进程重启 | 所有会话都会丢失，需要重新调用 `start-session` |
| 网络断开后自动重连 | `session_id` 不变；**cwd 会尽量恢复**；导出的环境变量、Shell 函数、后台任务不会恢复 |

会话只存在内存中，不会写入磁盘；只有 `~/.ssh-mcp/hosts.json` 里的主机配置会持久化。

### 启动会话：start-session

```json
{
  "host_id": "user@host.local"
}
```

可选传入 `sessionId`；不传则会生成一个 UUID。

返回示例（第一行是会话 ID）：

```
fff4b34b-56dd-4711-9555-c04e8b64249b
host_id=user@host.local
state=connected
cwd=/home/user
```

### 查看会话：list-sessions

```
session=fff4… host=host.local:22 user=user uptime=3m12s lastCommand=ls -la
```

返回当前活跃会话的 ID、主机、状态、cwd、uptime、重连次数、最近命令和最近问题等诊断信息。

### 执行命令：exec

```json
{
  "session_id": "fff4b34b-56dd-4711-9555-c04e8b64249b",
  "command": "pwd",
  "timeout_ms": 600000,
  "background": false
}
```

行为说明：

- 命令会先清洗（去除首尾空白、限制长度）。
- 输出从持久 Shell 捕获并以纯文本返回。
- `timeout_ms`（可选）只覆盖本次调用的默认超时。
- 非零退出码仍以成功结果返回文本，前缀为 `[exit_code=N]`，会话保持可用；传输/超时错误会抛出 `McpError`。
- **仅支持非交互命令**：编辑器/分页器/监视器（`vim`、`nano`、`less`、`top`、`watch`）、裸 REPL、`passwd`、嵌套 `ssh`、**交互式 git**（`rebase -i`、`add -i`、`clean -i`、任何 `git … -i`）会被立刻拒绝。请改用文件工具或非交互参数（`-y`、`python -c` 等）。
- **连接时 Shell 环境**：设置 `GIT_EDITOR=true`、`EDITOR=true`、`PAGER=cat`、`DEBIAN_FRONTEND=noninteractive`。
- **默认超时 2 分钟**，单次 `timeout_ms` 最大 **10 分钟**。如果命令超时，会中断命令、保存部分输出并返回错误；对长耗时任务请使用 `background: true`。
- **后台任务**：设置 `background: true` 后立即返回 `job_id`，任务在远程主机上脱离会话运行，用 `job` 工具管理。
- **无输出停滞**：默认关闭（仅由 `timeout_ms` 决定前台生命周期）。如需在长时间无输出时提前中止，可设置 `SSH_MCP_COMMAND_IDLE_STALL_MS`。检测到密码或 yes/no 提示时仍会快速中止。
- **大输出**：超过 `SSH_MCP_MAX_INLINE_OUTPUT_BYTES`（64KB）或 `SSH_MCP_MAX_INLINE_OUTPUT_LINES`（2000 行）时，完整输出保存到 `~/.ssh-mcp/outputs/` 下的 `.log` 文件，返回摘要、首尾片段和路径。清理采用流式处理，不会把整个文件读入内存，旧日志会自动回收。

成功示例：

```
/home/user
```

远程命令失败但仍可继续使用会话的示例：

```
[exit_code=1]
ls: cannot access 'missing': No such file or directory
```

### 关闭会话：close-session

```json
{
  "sessionId": "fff4b34b-56dd-4711-9555-c04e8b64249b"
}
```

关闭后会释放 Shell/SFTP 连接，会话 ID 失效；主机配置仍然保留。

### 编程调用

`execSshCommand(hostId, command, sessionId?)` 仍然作为导出函数保留，适合在代码中复用上面的会话机制。

---

## 远程文件与搜索工具

以下文件工具模仿 Claude Code / OpenCode 的本地文件工具，适合直接操作源代码和配置文件，优先使用它们而不是 `exec` + `cat`/`sed`/heredoc。

所有远程路径都优先使用绝对路径；相对路径会基于会话的远程 cwd 解析；支持 `~/...` 展开。

### read-file

```json
{
  "session_id": "<session_id>",
  "path": "/home/user/app/src/index.ts",
  "offset": 1,
  "limit": 2000
}
```

- 默认读取前 2000 行，每行带行号 `N: content`
- 单行超过 2000 字符会截断
- 二进制文件或超过 5MB 的文件会被拒绝并返回清晰错误
- 用 `offset` + `limit` 分页读取大文件

### write-file

```json
{
  "session_id": "<session_id>",
  "path": "/home/user/app/hello.txt",
  "content": "hello\n",
  "create_dirs": true
}
```

- 写入/覆盖完整文件；默认自动创建父目录
- 已有文件会原地写入（保留 inode、权限和所有者，对 Docker 单文件 bind mount 友好）；新文件使用临时文件 + rename
- 小改动请优先用 `edit-file`；二进制文件或目录请用 `upload`

### edit-file

```json
{
  "session_id": "<session_id>",
  "path": "/home/user/app/src/index.ts",
  "old_string": "const x = 1;",
  "new_string": "const x = 2;",
  "replace_all": false
}
```

- 精确字符串替换（类似 Claude Edit 语义）
- `old_string` 不存在或不唯一时会失败，除非 `replace_all=true`
- 修改前先 `read-file`，确保 `old_string` 的缩进和空白完全一致
- 原地写入，保留 inode、换行符类型和权限，适合 Docker 单文件挂载

### list-dir

```json
{
  "session_id": "<session_id>",
  "path": "/home/user/app"
}
```

- 目录以 `/` 结尾，文件可能显示大小
- 省略 `path` 时列出会话当前 cwd
- 条目过多时会截断（默认最多 500 条）
- 递归查找文件请用 `glob`

### glob

```json
{
  "session_id": "<session_id>",
  "pattern": "**/*.ts",
  "path": "/home/user/app",
  "head_limit": 100
}
```

- 按 glob 查找文件，优先于 `exec` + `find`
- 有 `rg` 时使用 `rg --files`，否则回退到 `find -name`
- 默认跳过 `.git` / `node_modules`
- 结果过多时会被 `head_limit` 截断（默认 100）

### grep

```json
{
  "session_id": "<session_id>",
  "pattern": "TODO|FIXME",
  "path": "/home/user/app",
  "include": "*.{ts,js}",
  "case_insensitive": false,
  "head_limit": 100
}
```

- 按正则搜索文件内容（ripgrep / grep -E 风格）
- 输出格式：`path:line:text`
- 无匹配时返回明确提示，不当作传输错误
- 在大目录上强烈建议配合 `path`、`include`、`head_limit` 缩小范围

---

## 文件传输

### upload

```json
{
  "session_id": "<session_id>",
  "local_path": "/Users/you/project/config.yaml",
  "remote_path": "/tmp/ssh-mcp-test/config.yaml",
  "recursive": true
}
```

- 本机 → 远程；优先使用 **rsync**（使用 `hosts.json` 中的主机密钥配置），否则回退到 **SFTP**
- rsync 上传会通过 `--rsync-path` 自动创建缺失的远端父目录；若 SFTP 也不可用，错误会同时保留 rsync 的真实失败原因和 SFTP 报错
- 上传目录时 `recursive` 默认为 `true`
- 本机路径必须位于 home、进程 cwd、`/tmp` 或 `SSH_MCP_LOCAL_ALLOW_PREFIXES` 指定的前缀下；符号链接和系统路径（`/etc`、`/bin` 等）会被拒绝
- 单次传输默认上限 `SSH_MCP_MAX_TRANSFER_BYTES`（100MB）；超限错误会提示调大该环境变量（重启 MCP 生效）或分片传输
- 符号链接不会被跟随

### download

```json
{
  "session_id": "<session_id>",
  "remote_path": "/var/log/app.log",
  "local_path": "/tmp/app.log",
  "recursive": false
}
```

- 远程 → 本机；同样优先 rsync，回退 SFTP，并在下载前检查远程大小
- 本机目标路径遵循同样的白名单限制
- 下载目录时 `recursive` 默认为 `true`

---

## 后台任务

后台任务由 `exec` 的 `background: true` 创建，在远程主机上脱离当前会话运行，SSH 断连或 MCP 重启后仍然存活；元数据保存在本机 `~/.ssh-mcp/jobs/`。

启动后立即返回 `job_id`、初始状态和日志路径：

```
job_id=...
state=started
log=...
```

使用 `job` 工具管理：

```json
{
  "action": "status",
  "job_id": "..."
}
```

`action` 支持：

- `status`：查看状态、退出码、PID、日志路径
- `logs`：查看日志尾部（`lines` 默认 80，最大 1000）
- `wait`：阻塞等待任务结束（`timeout_ms` 默认 120000，最大 600000；超时只会返回 running，不会杀掉任务）
- `kill`：终止整个进程组
- `list`：列出已保存的任务
- `clean`：清理超过指定天数（`older_than_days`，默认 7 天）的任务，同时删除本机元数据和远程任务目录/日志

`job_id` 除 `list`/`clean` 外必填。等待超过 2 分钟的任务建议用 `status`/`logs` 轮询。

典型 Agent 工作流：

```
manage-host list → start-session → upload（可选）→ glob / grep → read-file → edit-file → exec → download（可选）→ close-session
```

长任务：

```
exec background=true → job status/logs/wait → job clean
```

---

## 认证方式

1. **密码**：保存在 `hosts.json`，连接时传给 `ssh2`。仅建议在无法使用密钥时使用。
2. **私钥**：运行时读取 `keyPath`；支持加密私钥，需在启动 MCP 前设置 `SSH_MCP_KEY_PASSPHRASE`。
3. **SSH Agent（fallback）**：既没有密码也没有私钥、且存在 `SSH_AUTH_SOCK` 时，会将 Agent 传给 `ssh2`。Agent forwarding 默认**关闭**，设置 `SSH_MCP_AGENT_FORWARD=1` 开启。

---

## 主机密钥校验

连接时服务端会通过 `ssh2` 的 `hostVerifier` 校验远程主机密钥，并把固定指纹保存在 `~/.ssh-mcp/known_hosts.json`（权限 `600`）。

| `SSH_MCP_HOST_KEY_POLICY` | 行为 |
|---------------------------|------|
| `accept-new`（默认） | 未知主机：首次信任并写入固定指纹；已知主机密钥发生变化：**拒绝**（可能遭遇中间人攻击） |
| `strict` | 未知主机也**拒绝**，需要先手动写入指纹或临时切换策略 |
| `off` | 不校验（不推荐） |

`rsync` 传输使用同一套策略逻辑（`StrictHostKeyChecking=accept-new|yes` + `UserKnownHostsFile=~/.ssh-mcp/ssh_known_hosts`）。

---

## 超时、保活与重连

- 每个会话有**全局空闲超时**（默认 2 小时）。命令开始和结束时都会重置计时器。
- **长时间运行的命令不会被当作空闲**：命令仍在执行时会延迟空闲计时器，而不是销毁会话。
- **单条命令超时**（默认 **2 分钟**，最大 **10 分钟**）：超时会中断命令、把部分输出保存到 `~/.ssh-mcp/outputs/`，并在错误中返回路径和尾部输出；随后尝试 soft-recover，如果传输断开，同一个 `session_id` 会自动重连。超过 10 分钟的任务请用 `background: true`。
- **命令无输出停滞**：默认关闭；可选设置 `SSH_MCP_COMMAND_IDLE_STALL_MS` 在无新输出时提前中止。
- 空闲计时器到期且没有待处理命令时，会销毁会话并从 `activeSessions` 移除。
- 命令、退出码捕获和完成标记会包进同一个 shell 复合语句 `{ <命令>\n}; rc=$?; printf '__MCP_DONE__{uuid}%d\n' "$rc"` 一次性发送，避免多行脚本/标记留在 PTY 输入队列中被 `tcflush` 或读取 stdin 的命令吞掉；标记前的输出作为命令输出，标记后的数字作为退出码。

### 稳定性默认值（保活与重连）

- 默认启用 SSH 应用层 keepalive（间隔 15 秒，失败 3 次判定断开），减少 NAT/防火墙造成的静默断连。
- TCP/SSH 连接断开但会话 ID 仍被跟踪时，下一次 `exec` 会**自动重连**；**cwd 会尽量恢复，导出的环境变量、Shell 函数和后台任务不会恢复**。失败的连接尝试使用短暂指数退避。
- 连接后会探测 Shell 就绪标记，减少首次命令混入 MOTD/提示符噪声；每次 `exec` 前会清理残留缓冲。
- 输出超过内联阈值后会流式写入本机 `.log` 文件，不会因为输出过大而直接断开会话。
- 非零退出码以 `[exit_code=N]` 文本返回（工具调用本身仍成功）；传输失败仍抛出错误。
- `exec` 支持可选的单次 `timeout_ms`；会话工具同时接受 `session_id` / `sessionId`。
- 收到 `SIGINT` / `SIGTERM` 时会清理所有会话。
- MCP 进程重启后内存会话全部丢失，需要重新 `start-session`。
- 日志输出到 **stderr**，前缀为 `[ssh-mcp]`（connect / disconnect / timeout / dispose）。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `SSH_MCP_SESSION_TTL_MS` | `7200000` (2h) | 会话空闲多久后自动销毁 |
| `SSH_MCP_COMMAND_TIMEOUT_MS` | `120000` (2m) | 单条命令默认超时 |
| `SSH_MCP_MAX_COMMAND_TIMEOUT_MS` | `600000` (10m) | 单次 `timeout_ms` 硬上限 |
| `SSH_MCP_COMMAND_IDLE_STALL_MS` | `0`（关闭） | 命令无新输出多久后提前中止 |
| `SSH_MCP_MAX_INLINE_OUTPUT_BYTES` | `65536` (64KB) | 超过后输出落盘到本机 `.log` |
| `SSH_MCP_MAX_INLINE_OUTPUT_LINES` | `2000` | 超过行数也落盘 |
| `SSH_MCP_OUTPUT_RETENTION_DAYS` | `7` | 本机输出日志保留天数 |
| `SSH_MCP_OUTPUT_MAX_FILES` | `100` | 本机输出日志最多保留文件数 |
| `SSH_MCP_OUTPUT_MAX_BYTES` | `209715200` (200MB) | 本机输出日志总大小上限 |
| `SSH_MCP_OUTPUTS_DIR` | `~/.ssh-mcp/outputs` | 本机输出日志目录 |
| `SSH_MCP_JOBS_DIR` | `~/.ssh-mcp/jobs` | 后台任务元数据目录 |
| `SSH_MCP_JOB_SESSION_TTL_MS` | `600000` (10m) | 内部 job 查询会话空闲 TTL |
| `SSH_MCP_KEEPALIVE_INTERVAL_MS` | `15000` (15s) | SSH keepalive 间隔 |
| `SSH_MCP_KEEPALIVE_COUNT_MAX` | `3` | keepalive 失败多少次后断开 |
| `SSH_MCP_MAX_OUTPUT_BYTES` | `8388608` (8MB) | 旧版内存输出上限（溢出时现在改为落盘） |
| `SSH_MCP_MAX_FILE_READ_BYTES` | `5242880` (5MB) | `read-file` / `edit-file` 可读文件大小上限 |
| `SSH_MCP_MAX_FILE_WRITE_BYTES` | `5242880` (5MB) | `write-file` / `edit-file` 写入内容上限 |
| `SSH_MCP_MAX_TRANSFER_BYTES` | `104857600` (100MB) | `upload` / `download` 单次总大小上限 |
| `SSH_MCP_LOCAL_ALLOW_PREFIXES` | _(home, cwd, /tmp)_ | 额外的本机允许路径前缀，逗号分隔 |
| `SSH_MCP_SHELL_READY_TIMEOUT_MS` | `5000` (5s) | 连接后等待 Shell 就绪标记时间 |
| `SSH_MCP_SHELL_HEALTH_PING_TIMEOUT_MS` | `4000` (4s) | 执行前 Shell 健康探测超时 |
| `SSH_MCP_SHELL_HEALTH_PING_INTERVAL_MS` | `45000` (45s) | 距上次活动超过该时间则执行前 ping 一次 |
| `SSH_MCP_SHELL_SOFT_RECOVER_WAIT_MS` | `400` | 超时/停滞发送 Ctrl-C 后等待 Shell 回落时间 |
| `SSH_MCP_HOST_KEY_POLICY` | `accept-new` | `accept-new` \| `strict` \| `off` |
| `SSH_MCP_KEY_PASSPHRASE` | _(空)_ | 加密私钥的 passphrase |
| `SSH_MCP_AGENT_FORWARD` | _(关闭)_ | 设为 `1` 开启 SSH Agent forwarding |
| `SSH_MCP_DISABLE_MAIN` | _(空)_ | 设为 `1` 时不启动 stdio 服务（测试/脚本导入用） |

---

## 项目结构

```
ssh-mcp/
├── build/                     # TypeScript 编译产物（npm run build）
├── src/
│   ├── index.ts               # 入口及对外导出
│   ├── config.ts              # 环境变量默认值、版本、日志
│   ├── hosts.ts               # hosts.json 增删改查 + 连接配置
│   ├── known-hosts.ts         # 主机密钥固定/校验
│   ├── session.ts             # PersistentSession（Shell + SFTP + 传输）
│   ├── tools.ts               # MCP 工具注册
│   ├── command.ts             # 命令清洗、glob/grep 构造、交互防护
│   ├── file-edit.ts           # 精确编辑与读取格式化
│   ├── local-path.ts          # 上传/下载本机路径白名单
│   ├── remote-path.ts         # 远程路径规范化/拼接
│   ├── output.ts              # 大输出落盘与展示
│   ├── jobs.ts                # 后台任务管理
│   └── util.ts                # 通用工具
├── test/                      # Vitest 单元测试与可选集成测试
├── scripts/
│   ├── live-file-tools-test.mjs  # 实机文件工具冒烟测试（需设置 SSH_MCP_TEST_HOST_ID）
│   └── live-p0-p1-test.mjs       # 实机 P0/P1 冒烟测试（需设置 SSH_MCP_TEST_HOST_ID）
├── docker-compose.yml         # 可选 OpenSSH 测试环境
├── package.json
└── README.md

运行时文件（每个用户独立）：
  ~/.ssh-mcp/hosts.json
  ~/.ssh-mcp/known_hosts.json
  ~/.ssh-mcp/ssh_known_hosts
  ~/.ssh-mcp/outputs/*.log
  ~/.ssh-mcp/jobs/
```

---

## 测试

运行单元测试（Vitest）：

```bash
npm test
```

可选 SSH 集成测试（需要 Docker，监听 2222 端口）：

```bash
SSH_MCP_INTEGRATION=1 npm test -- test/integration.ssh.test.ts
```

没有 Docker 时集成测试会自动跳过。

### 实机冒烟测试

`scripts/live-*.mjs` 会读取本机 `~/.ssh-mcp/hosts.json` 里已配置的主机，并只在远端 `/tmp/ssh-mcp-test-<uuid>/` 下创建和清理临时文件。运行前必须显式指定主机 ID：

```bash
SSH_MCP_TEST_HOST_ID='user@host.local' node scripts/live-file-tools-test.mjs
SSH_MCP_TEST_HOST_ID='user@host.local' node scripts/live-p0-p1-test.mjs
```

---

## 常见问题

| 现象 | 可能原因 | 处理方式 |
|------|----------|----------|
| `Host 'xyz' already exists` | `host_id` 重复 | 用 `manage-host action=edit` 修改，或换一个新 ID |
| `Host 'xyz' not found` | 没有对应主机配置 | 先 `manage-host action=list`；需要时用 `action=add` 添加 |
| `Error (code X): …` / `[exit_code=N]` | 远程命令返回非零退出码 | 查看命令输出；会话仍然可用 |
| 会话从 `list-sessions` 消失 | 达到空闲超时 | 重新 `start-session` 或减少空闲时间 |
| `Permission denied (publickey)` | 缺少凭据 | 检查 `keyPath` 或 SSH Agent 中是否有正确密钥 |
| `Invalid key path` | `keyPath` 解析失败或文件不存在 | 提供存在且正确的绝对路径或 `~/` 路径 |
| 客户端找不到 `ssh-mcp` 命令 | 没有 `npm link`，或 GUI 客户端不继承 PATH | 在仓库目录执行 `npm link`，或在配置里写绝对路径 |
| 安装了 `npm` 上的 `ssh-mcp` 但功能对不上 | 那是其他仓库的同名包 | 卸载它，按本 README 从源码构建并 `npm link` |
| 修改了 `src/` 但客户端行为没变 | 没有重新构建 | 执行 `npm run build` 后重启 MCP 客户端 |

---

## 安全注意事项

- `~/.ssh-mcp/hosts.json` 属于敏感文件，里面可能包含明文密码或私钥路径；建议权限保持 `600`。
- 尽量使用密钥或 SSH Agent 认证，避免保存明文密码。
- 主机密钥指纹保存在 `~/.ssh-mcp/known_hosts.json`，默认策略 `accept-new`。
- 限制配置权限：`chmod 600 ~/.ssh-mcp/hosts.json ~/.ssh-mcp/known_hosts.json`。
- 会话继承所配置 SSH 用户的全部权限，**没有远程路径沙箱**，请谨慎授权生产主机。
- `upload` / `download` 只允许本机 home、cwd、`/tmp` 及 `SSH_MCP_LOCAL_ALLOW_PREFIXES` 下的路径，并拒绝符号链接和系统路径。
- 大输出日志会落在本机 `~/.ssh-mcp/outputs/`，可能包含远程命令输出，请按需清理。
- 长时间运行的会话可以手动关闭，或依赖空闲超时自动回收。

---

## 贡献与许可

欢迎提交 Issue 和 Pull Request：

1. Fork 仓库并创建分支。
2. 修改代码时补充测试和文档。
3. 提交 PR 前运行 `npm run build` 和 `npm run test`。
4. 遵守 [Code of Conduct](./CODE_OF_CONDUCT.md)。

许可证：[MIT](./LICENSE)
