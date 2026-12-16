# SSH MCP Server

> A Model Context Protocol (MCP) server that gives LLM clients safe, persistent SSH access to remote machines.

---

## Table of Contents

1. [Overview](#overview)
2. [Key Features](#key-features)
3. [Architecture](#architecture)
4. [Installation](#installation)
5. [Running the Server](#running-the-server)
6. [Client Integrations](#client-integrations)
7. [Host Configuration](#host-configuration)
8. [Session Management](#session-management)
9. [Authentication Modes](#authentication-modes)
10. [Host key verification](#host-key-verification)
11. [Timeouts & Inactivity Handling](#timeouts--inactivity-handling)
12. [Directory Structure](#directory-structure)
13. [Using the MCP Tools](#using-the-mcp-tools)
14. [Testing](#testing)
15. [Troubleshooting](#troubleshooting)
16. [Security Considerations](#security-considerations)
17. [Contributing](#contributing)
18. [License](#license)

---

## Overview

`ssh-mcp` lets MCP-compatible clients (such as Claude Code, Cursor, or custom MCP inspectors) control remote machines through SSH. Once hosts are registered, the server maintains persistent shell sessions that retain environment state between commands—ideal for multi-step workflows, long-running processes, or interactive diagnostics.

The server is implemented in TypeScript on top of the official [@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk).

---

## Key Features

- **MCP-compliant:** exposes functionality through standard MCP tool definitions.
- **Persistent sessions (in-process):** keep a shell alive across multiple `exec` calls in the **same MCP process** (cwd / shell state). Not durable across MCP restarts.
- **Remote file tools (Claude/OpenCode-style):** `read-file`, `write-file`, `edit-file`, `list-dir` over SFTP so agents can edit remote code without shell heredocs/sed.
- **Remote search tools:** `glob` and `grep` (prefer over `exec` + find/rg).
- **Transfer tools:** `upload` / `download` (local ↔ remote; rsync when available, else SFTP; download pre-checks remote size).
- **Stored host profiles:** manage SSH targets through durable JSON configuration (`~/.ssh-mcp/hosts.json`).
- **Host key verification:** default `accept-new` (first trust + pin; mismatch rejected). See `SSH_MCP_HOST_KEY_POLICY`.
- **Flexible authentication:** supports passwords, private keys, and SSH agent forwarding (fallback).
- **Timeout & cleanup safeguards:** sessions auto-close after prolonged inactivity; long-running commands defer idle dispose; each command has its own timeout.
- **Interactive-command guard (Claude/OpenCode-inspired):** refuses TUI/REPL/`git -i`; shell init sets `GIT_EDITOR=true`, `PAGER=cat`, `DEBIAN_FRONTEND=noninteractive`; detects password/yes-no prompts; idle-stall fails faster than full command timeout. Default command timeout **2 minutes** (max 10 minutes).
- **Keepalive & auto-reconnect:** SSH keepalives reduce silent drops; if the link dies but the session id remains, the next `exec` reconnects automatically (**cwd restored when possible; exported env is not**).
- **Background jobs:** `exec background=true` runs detached on the remote host (`job` tool: status/logs/wait/kill/list/clean); survives SSH drops and MCP restarts. Remote job dirs/logs use mode 700/600; `job action=clean` removes jobs older than 7 days by default.
- **Large output spill:** outputs over 64KB or 2000 lines are written to `~/.ssh-mcp/outputs/*.log`; MCP returns a summary, first/last lines, and the path.
- **Structured listings:** query active sessions and saved hosts directly from the MCP client.

---

## Architecture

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
            └─> list-sessions

Persistent configuration → ~/.ssh-mcp/hosts.json
Host key pins             → ~/.ssh-mcp/known_hosts.json
```

Each active session maintains:
- SSH connection via [`ssh2`](https://www.npmjs.com/package/ssh2) with host key verification
- Shell channel (`conn.shell`) for `exec` (designed for non-interactive commands)
- Lazy SFTP channel for file tools (`read-file` / `write-file` / `edit-file` / `list-dir`)
- Buffered command output with UUID completion markers + idle-stall watchdog
- Inactivity timer (defaults to 2 hours)

---

## Installation

Install the published package from npm so the `ssh-mcp` executable is available in your environment.

### Global install (preferred)

```bash
npm install -g ssh-mcp
```

Launch the server anywhere by running `ssh-mcp`.

### Project-local install

Inside your project:

```bash
npm install ssh-mcp
```

Run the server with `npx ssh-mcp` (or reference `./node_modules/.bin/ssh-mcp`).

> Building from source is only required for contributing. See the [Contributing](#contributing) section if you plan to work on the codebase itself.

---

### Claude Desktop

Add an entry to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or the appropriate config path on Windows/Linux:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "npx",
      "args": [
        "ssh-mcp"
      ]
    }
  }
}
```

Restart Claude Desktop after saving the file. You can now use the MCP Inspector or the command palette (`Cmd/Ctrl+Shift+O`) to call tools like `manage-host` and `start-session`.

### Claude Code (VS Code extension)

Update the Claude Code workspace settings (`.vscode/settings.json` or global settings) with:

```json
{
  "claude.mcpServers": {
    "ssh-mcp": {
      "command": "npx",
      "args": [
        "ssh-mcp"
      ]
    }
  }
}
```

Reload the window. The MCP panel will list `ssh-mcp`, and commands are available via the command palette (`Ctrl/Cmd+Shift+P` → “Claude: Run MCP Tool”).

### Codex (OpenAI GPT-4o/5 with MCP)

Create or edit `~/.config/openai-codex/mcp.toml` (the path may differ per platform—use the location documented by the client). Add:

```toml
[mcpServers."ssh-mcp"]
command = "npx"
args = ["ssh-mcp"]
```

Restart Codex or re-open the MCP inspector. The `ssh-mcp` tools will appear under the configured servers list.

### Cursor IDE

Open Cursor settings → “Model Context Protocol” (or edit `~/Library/Application Support/Cursor/mcp.json` directly) and include:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "npx",
      "args": [
        "ssh-mcp"
      ]
    }
  }
}
```

After saving, reload Cursor. The MCP sidebar exposes the server; you can invoke tools via chat or the command palette (`Cmd/Ctrl+Shift+L`).

> **Tip:** If you prefer an explicit path instead of relying on `npx`, replace the command/args with the absolute path to the executable (`node_modules/.bin/ssh-mcp` for local installs or `/usr/local/lib/node_modules/ssh-mcp/build/index.js` for global installs). 

---

## Running the Server

```bash
ssh-mcp
```

The server is purely stdio-based. Once running it prints:

```
SSH MCP Server running on stdio
```

You can register it with Claude Code or any other MCP client by pointing to the executable installed from npm:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "npx",
      "args": [
        "ssh-mcp"
      ]
    }
  }
}
```

If you prefer to rely on PATH resolution (e.g., after a global install), you can simplify the entry to `{ "command": "ssh-mcp" }`.

> **Note:** The server no longer accepts CLI arguments for host/user/password. Everything is configured dynamically via MCP tools.

---

## Host Configuration

### Host Storage

- Hosts are persisted in `~/.ssh-mcp/hosts.json`.
- The directory is created automatically if it does not exist.
- File format:

```json
{
  "hosts": [
    {
      "id": "host",
      "host": "host.local",
      "port": 22,
      "username": "user",
      "password": "...",     // optional
      "keyPath": "~/.ssh/id_rsa" // optional
    }
  ]
}
```

Fields:
- `id` (string) — unique identifier used by all session commands.
- `host` (string) — hostname or IP.
- `port` (number, default 22) — SSH port.
- `username` (string) — SSH user.
- `password` (optional string) — password auth.
- `keyPath` (optional string) — private key path; tilde expansion supported.
    - If neither `password` nor `keyPath` is provided, the server attempts to use the local SSH agent via `SSH_AUTH_SOCK` (with agent forwarding enabled).

> The MCP tools ensure this file remains well-formed; never edit it manually unless you know what you’re doing.

### Managing Hosts

Tool: **`manage-host`** (single tool for list / add / edit / remove)

#### List

```json
{ "action": "list" }
```

Returns one host per line:

```
id=host host=host.local:22 user=user auth=agent
```

`auth`: `password` | `key` | `agent` (passwords are never printed).

#### Add

```json
{
  "action": "add",
  "host_id": "user@host.local",
  "host": "host.local",
  "port": 22,
  "username": "user",
  "password": "optional",
  "keyPath": "optional"
}
```

- `host_id` / `host` / `username` required; `port` defaults to 22.
- Prefer `keyPath` or agent over `password` (passwords are stored in plaintext JSON).
- Does not open a session — call `start-session` next.

#### Edit

```json
{
  "action": "edit",
  "host_id": "user@host.local",
  "port": 2222
}
```

Partial update: only pass fields to change. Active sessions keep old credentials until `close-session` + `start-session`.

#### Remove

```json
{
  "action": "remove",
  "host_id": "user@host.local"
}
```

Deletes the entry from `hosts.json`. Does **not** close active sessions — close them manually if needed.

---

## Session Management

### What “persistent session” means

| Scope | Behavior |
|-------|----------|
| Same MCP process | `session_id` stays valid; shell cwd and shell-local state can carry across `exec` calls |
| MCP client / process restart | All sessions are gone — call `start-session` again |
| After network drop + auto-reconnect | Same `session_id`; **cwd** is restored when possible; **exported env, functions, background jobs are not** |

Sessions are **not** written to disk. Only host profiles in `~/.ssh-mcp/hosts.json` persist.

### Starting a Session

Tool: **`start-session`**

```json
{
  "host_id": "user@host.local"
}
```

Optionally you can supply `sessionId`; otherwise, a UUID is returned.

Example response (first line is the session id for compatibility):

```
fff4b34b-56dd-4711-9555-c04e8b64249b
host_id=user@host.local
state=connected
cwd=/home/user
```

### Listing Sessions

Tool: **`list-sessions`**

Shows all active sessions with metadata:

```
session=fff4… host=host.local:22 user=user uptime=3m12s lastCommand=ls -la
```

### Executing Commands

Tool: **`exec`**

```json
{
  "session_id": "fff4b34b-56dd-4711-9555-c04e8b64249b",
  "command": "pwd",
  "timeout_ms": 600000
}
```

- Commands are sanitized (trimmed, length-limited).
- Output is captured from the persistent shell and returned as plain text.
- `timeout_ms` (optional) overrides the default per-command timeout for this call only.
- `sessionId` is accepted as an alias of `session_id`.
- Non-zero exit codes still return successfully as text, prefixed with `[exit_code=N]` (session stays open). Transport/timeout failures raise `McpError`.
- **Non-interactive only** (harder than Claude/OpenCode soft prompt rules): editors/pagers/monitors (`vim`, `nano`, `less`, `top`, `watch`), bare REPLs, `passwd`, nested `ssh`, and **git interactive** (`rebase -i`, `add -i`, `clean -i`, any `git … -i`) are **rejected immediately**. Prefer `read-file` / `edit-file` / batch flags (`-y`, `python -c`, …).
- **Shell env on connect:** `GIT_EDITOR=true`, `EDITOR=true`, `PAGER=cat`, `DEBIAN_FRONTEND=noninteractive` (same idea as Claude setting `GIT_EDITOR=true` so git never opens vim).
- **Default timeout 2 minutes** (Claude/OpenCode default); per-call `timeout_ms` up to **10 minutes** max. Timeout error text notes: only raise timeout if the job is long and **not** waiting for interactive input.
- **Background jobs:** set `background: true` for long/silent/large-log commands (builds, deploys, tail-buffered pipes). Returns `job_id` immediately; manage with the `job` tool (`action=status|logs|wait|kill|list`).
- **Idle stall:** disabled by default (only `timeout_ms` decides foreground lifetime). Set `SSH_MCP_COMMAND_IDLE_STALL_MS` to re-enable early abort on silent commands. Interactive password/yes-no prompts at end of output still abort quickly.
- **Large output:** over `SSH_MCP_MAX_INLINE_OUTPUT_BYTES` (64KB) or `SSH_MCP_MAX_INLINE_OUTPUT_LINES` (2000), full output is saved locally under `~/.ssh-mcp/outputs/` and the result shows a summary + path + bounded head/tail preview. Cleanup is streaming (never loads the whole file) and old logs are pruned automatically.

Example output (success):

```
/home/user
```

Example output (remote command failed, session still usable):

```
[exit_code=1]
ls: cannot access 'missing': No such file or directory
```

### Remote file tools (SFTP)

These mirror Claude Code / OpenCode local tools. Prefer them over `exec` + `cat`/`sed`/heredoc when working with source or config files.

#### `read-file`

```json
{
  "session_id": "<id>",
  "path": "/home/user/app/src/index.ts",
  "offset": 1,
  "limit": 2000
}
```

- Default: first 2000 lines, each prefixed as `N: content`
- Relative paths resolve against the session remote cwd (`~/...` supported when the server allows)
- Binary / oversized files are rejected with a clear error

#### `write-file`

```json
{
  "session_id": "<id>",
  "path": "/home/user/app/hello.txt",
  "content": "hello\n",
  "create_dirs": true
}
```

- Overwrites existing files; creates parent dirs by default
- Existing files are overwritten in place (preserves inode, mode, owner — bind-mount friendly); new files use temp + rename
- Prefer `edit-file` for small changes to existing files

#### `edit-file`

`edit-file` writes in place (preserves inode, mode, owner — safe for single-file Docker bind mounts; no container restart needed for content visibility, though the app should reload).

```json
{
  "session_id": "<id>",
  "path": "/home/user/app/src/index.ts",
  "old_string": "const x = 1;",
  "new_string": "const x = 2;",
  "replace_all": false
}
```

- Exact string replace (Claude Edit semantics)
- Fails if `old_string` is missing or not unique (unless `replace_all=true`)
- Read the file first so `old_string` matches exactly (including indentation)

#### `list-dir`

```json
{
  "session_id": "<id>",
  "path": "/home/user/app"
}
```

- Directories end with `/`; files may show size
- Prefer this over `exec` + `ls` for browsing

#### `glob`

```json
{
  "session_id": "<id>",
  "pattern": "**/*.ts",
  "path": "/home/user/app",
  "head_limit": 100
}
```

- Prefer over `exec` + `find`
- Uses `rg --files` when available, otherwise `find -name`
- Skips `.git` / `node_modules` by default

#### `grep`

```json
{
  "session_id": "<id>",
  "pattern": "TODO|FIXME",
  "path": "/home/user/app",
  "include": "*.{ts,js}",
  "case_insensitive": false,
  "head_limit": 100
}
```

- Prefer over `exec` + `rg`/`grep`
- Output lines: `path:line:text`
- No matches returns a clear empty message (not a transport error)

#### `upload`

```json
{
  "session_id": "<id>",
  "local_path": "/Users/you/project/config.yaml",
  "remote_path": "/tmp/ssh-mcp-test/config.yaml",
  "recursive": true
}
```

- Local → remote; uses **rsync** when available (with host key from `hosts.json`), otherwise **SFTP**
- Directories require recursive (default true)
- Local path must be under home, cwd, `/tmp`, or `SSH_MCP_LOCAL_ALLOW_PREFIXES`
- Size limit: `SSH_MCP_MAX_TRANSFER_BYTES` (default 100MB)

#### `download`

```json
{
  "session_id": "<id>",
  "remote_path": "/var/log/app.log",
  "local_path": "/tmp/app.log",
  "recursive": false
}
```

- Remote → local; same rsync/SFTP fallback and local path allowlist

### Typical agent workflow

```
start-session → upload (optional) → glob / grep → read-file → edit-file → exec → download (optional) → close-session
```

### Closing Sessions

Tool: **`close-session`**

```json
{
  "sessionId": "fff4b34b-56dd-4711-9555-c04e8b64249b"
}
```

> Note: session IDs for `close-session` use `sessionId` (camelCase) to remain backwards compatible with the underlying tool definition.

### Legacy Helper

Function `execSshCommand(hostId, command, sessionId?)` remains exported for programmatic use and simply delegates through the session machinery described above.

---

## Authentication Modes

1. **Password** — stored in `hosts.json`; transmitted to `ssh2` during connection.
2. **Private key** — `keyPath` read at runtime; supports encrypted keys (prompt user to set `SSH_MCP_KEY_PASSPHRASE` before launch if needed).
3. **SSH agent (fallback)** — if neither password nor key is set and `SSH_AUTH_SOCK` is present, the agent is passed to `ssh2`. Agent forwarding is **off** by default (`SSH_MCP_AGENT_FORWARD=1` to enable).

---

## Host key verification

On connect, the server verifies the remote host key (via `ssh2` `hostVerifier`) and stores pins in `~/.ssh-mcp/known_hosts.json` (mode `600`).

| `SSH_MCP_HOST_KEY_POLICY` | Behavior |
|---------------------------|----------|
| `accept-new` (default) | Unknown host: trust once and pin. Known host with **changed** key: **reject** (possible MITM). |
| `strict` | Unknown host: **reject** until you add a pin (or switch policy temporarily). |
| `off` | No verification (not recommended). |

`rsync` transfers use the same policy family (`StrictHostKeyChecking=accept-new|yes` + `UserKnownHostsFile=~/.ssh-mcp/ssh_known_hosts`).

---

## Timeouts & Inactivity Handling

- Each session has a **global inactivity timeout** (default 2 hours). The timer resets when a command starts and when it finishes.
- **Long-running commands are not treated as idle**: while a command is still pending, the idle timer is deferred instead of disposing the session.
- **Per-command timeout** (default **2 minutes**, max **10 minutes**): if a command does not finish in time, it is interrupted, partial output is saved under `~/.ssh-mcp/outputs/` and its path + tail are returned in the error; soft-recover is attempted and the same `session_id` auto-reconnects if the transport dropped. Use `background: true` for longer jobs.
- **Command idle stall:** disabled by default; optionally set `SSH_MCP_COMMAND_IDLE_STALL_MS` to abort early when no output arrives.
- If the idle timer elapses with no pending command, the session is disposed and removed from `activeSessions`.
- Command completion uses a UUID marker: `printf '__MCP_DONE__{uuid}%d\n' $?`. Output before the marker is returned; numeric code after the marker becomes the exit status.

### Stability defaults (keepalive & reconnect)

- SSH **application-level keepalive** is enabled by default (`keepaliveInterval` 15s, `keepaliveCountMax` 3) to reduce silent drops by NAT/firewalls.
- If the TCP/SSH link drops but the session id is still tracked, the next `exec` **auto-reconnects**. **cwd is restored when possible; exported environment variables, shell functions, and background jobs are not.** Failed reconnects use short exponential backoff.
- Shell readiness is probed after connect (ready marker) so the first command is less likely to include MOTD/prompt noise; each `exec` clears residual buffer first.
- Command output is streamed to a local `.log` file once it exceeds the inline threshold; overflowing no longer tears down the session.
- Non-zero exit codes are returned as text with a `[exit_code=N]` prefix (tool call still succeeds). Transport failures still raise errors.
- `exec` accepts optional `timeout_ms` per call; `session_id` / `sessionId` are accepted as aliases on session tools.
- On `SIGINT`/`SIGTERM`, all sessions are disposed cleanly.
- If the MCP process restarts, all in-memory sessions are gone — call `start-session` again.
- Logs go to **stderr** with prefix `[ssh-mcp]` (connect / disconnect / timeout / dispose).
- `~/.ssh-mcp/hosts.json` and `known_hosts.json` are written with mode `600`. Encrypted private keys can use `SSH_MCP_KEY_PASSPHRASE`. Agent forwarding is off by default (`SSH_MCP_AGENT_FORWARD=1` to enable).

### Environment variables

| Variable | Default | Meaning |
|----------|---------|---------|
| `SSH_MCP_SESSION_TTL_MS` | `7200000` (2h) | Idle TTL before session dispose |
| `SSH_MCP_COMMAND_TIMEOUT_MS` | `120000` (2m) | Default max wait for a single command (Claude/OpenCode-aligned) |
| `SSH_MCP_MAX_COMMAND_TIMEOUT_MS` | `600000` (10m) | Hard cap for per-call `timeout_ms` |
| `SSH_MCP_COMMAND_IDLE_STALL_MS` | `0` (disabled) | Optional early abort if no new output for this long |
| `SSH_MCP_MAX_INLINE_OUTPUT_BYTES` | `65536` (64KB) | Larger exec output spills to local `.log` |
| `SSH_MCP_MAX_INLINE_OUTPUT_LINES` | `2000` | More lines than this also spills to local `.log` |
| `SSH_MCP_OUTPUT_RETENTION_DAYS` | `7` | Prune local output `.log` older than this many days |
| `SSH_MCP_OUTPUT_MAX_FILES` | `100` | Max local output `.log` files kept |
| `SSH_MCP_OUTPUT_MAX_BYTES` | `209715200` (200MB) | Max total size of kept local output logs |
| `SSH_MCP_JOB_SESSION_TTL_MS` | `600000` (10m) | Idle TTL for internal job query sessions |
| `SSH_MCP_KEEPALIVE_INTERVAL_MS` | `15000` (15s) | SSH keepalive interval |
| `SSH_MCP_KEEPALIVE_COUNT_MAX` | `3` | Failed keepalives before drop |
| `SSH_MCP_MAX_OUTPUT_BYTES` | `8388608` (8MB) | Legacy memory cap (overflow now spills instead of disconnecting) |
| `SSH_MCP_MAX_FILE_READ_BYTES` | `5242880` (5MB) | Max file size for read-file / edit-file |
| `SSH_MCP_MAX_FILE_WRITE_BYTES` | `5242880` (5MB) | Max content size for write-file / edit-file |
| `SSH_MCP_MAX_TRANSFER_BYTES` | `104857600` (100MB) | Max total size for upload / download |
| `SSH_MCP_LOCAL_ALLOW_PREFIXES` | _(home,cwd,/tmp)_ | Extra comma-separated local path prefixes |
| `SSH_MCP_SHELL_READY_TIMEOUT_MS` | `5000` (5s) | Wait for shell ready marker after connect |
| `SSH_MCP_HOST_KEY_POLICY` | `accept-new` | `accept-new` \| `strict` \| `off` |
| `SSH_MCP_KEY_PASSPHRASE` | _(empty)_ | Passphrase for encrypted private keys |
| `SSH_MCP_AGENT_FORWARD` | _(off)_ | Set to `1` to enable agent forwarding |

---

## Directory Structure

```
ssh-mcp/
├── build/                     # Compiled JS output (npm run build)
├── src/
│   ├── index.ts               # Entry + re-exports
│   ├── config.ts              # Env defaults, version, logging
│   ├── hosts.ts               # hosts.json CRUD + ConnectConfig
│   ├── known-hosts.ts         # Host key pin / verification
│   ├── session.ts             # PersistentSession (shell + SFTP + transfer)
│   ├── tools.ts               # MCP tool registration
│   ├── command.ts             # sanitize, glob/grep builders, interactive guards
│   ├── file-edit.ts           # exact edit + read formatting
│   ├── local-path.ts          # upload/download local allowlist
│   ├── remote-path.ts         # remote path normalize/join
│   └── util.ts                # shared helpers
├── test/                      # Vitest (unit + optional integration)
├── docker-compose.yml         # Optional OpenSSH for integration
├── scripts/live-file-tools-test.mjs
├── package.json
└── README.md
# Runtime (per user):
#   ~/.ssh-mcp/hosts.json
#   ~/.ssh-mcp/known_hosts.json
#   ~/.ssh-mcp/ssh_known_hosts
```

---

## Using the MCP Tools

Below is a typical workflow using Claude Code (commands start with `/mcp`), but the same JSON payloads apply to any MCP inspector.

1. **List / add host**
   ```
   /mcp ssh-mcp manage-host {"action":"list"}
   /mcp ssh-mcp manage-host {"action":"add","host_id":"host","host":"host.local","username":"user","keyPath":"~/.ssh/id_ed25519"}
   ```

2. **Start session**
   ```
   /mcp ssh-mcp start-session {"host_id":"host"}
   ```
   → returns `session_id`

3. **Run commands**
   ```
   /mcp ssh-mcp exec {"session_id":"<id>","command":"pwd"}
   /mcp ssh-mcp exec {"session_id":"<id>","command":"ls -la"}
   ```

4. **Inspect**
   ```
   /mcp ssh-mcp list-sessions
   /mcp ssh-mcp manage-host {"action":"list"}
   ```

5. **Close session**
   ```
   /mcp ssh-mcp close-session {"sessionId":"<id>"}
   ```

---

## Testing

Unit tests (Vitest):

```bash
npm run test
```

Optional SSH integration (requires Docker + compose service on port 2222):

```bash
SSH_MCP_INTEGRATION=1 npm test -- test/integration.ssh.test.ts
```

Without Docker, integration cases skip automatically. Manual live checks can also use `scripts/live-file-tools-test.mjs`.

---

## Troubleshooting

| Symptom | Possible Cause | Suggested Action |
|---------|----------------|------------------|
| `Host 'xyz' already exists` | Duplicate `host_id` | Use `manage-host action=edit` or pick a new ID. |
| `Host 'xyz' not found` | Missing entry | Run `manage-host action=list`; add with `action=add` if needed. |
| `Error (code X): …` | Remote command returned non-zero | Inspect the command output. The session remains open. |
| Session disappears from `list-sessions` | Inactivity timeout reached | Start a new session or reduce idle periods. |
| Permission denied (publickey) | Missing credentials | Ensure `keyPath` or agent has the right key. |
| `Invalid key path` | `keyPath` resolved to undefined or missing file | Provide an absolute/tilde path that exists. |

---

## Security Considerations

- Treat `~/.ssh-mcp/hosts.json` as sensitive; it may contain passwords or key paths.
- Prefer key-based or agent authentication where possible.
- Host keys are pinned under `~/.ssh-mcp/known_hosts.json` (default policy `accept-new`).
- Limit config permissions: `chmod 600 ~/.ssh-mcp/hosts.json ~/.ssh-mcp/known_hosts.json`.
- Sessions inherit all privileges of the configured SSH user; there is no remote path sandbox.
- Upload/download only allow local paths under home, cwd, `/tmp` (and extras via env).
- Long-running sessions can be closed manually or rely on the inactivity timeout.

---

## Contributing

1. Fork the repo and create a branch.
2. Make your changes with tests and documentation updates.
3. Run `npm run build` and `npm run test` before submitting a PR.
4. Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

Issues and feature requests are welcome via GitHub.

---

## License

[MIT](./LICENSE)

---

**Happy automating!** If this project improves your workflow, please star the repository or share feedback. Your contributions help make remote development safer and simpler for everyone. 


