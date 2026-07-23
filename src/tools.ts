import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import {
  DEFAULT_COMMAND_IDLE_STALL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_READ_LINE_LIMIT,
  DEFAULT_SEARCH_HEAD_LIMIT,
  MAX_COMMAND_TIMEOUT_MS,
  PACKAGE_VERSION,
} from './config.js';
import { sanitizeCommand } from './command.js';
import { formatCommandResult, resolveSessionId } from './util.js';
import { readHosts, writeHosts, getHostConfig } from './hosts.js';
import {
  activeSessions,
  getOrCreateSession,
  PersistentSession,
} from './session.js';

// ---------------------------------------------------------------------------
// 共用参数 schema 文案（给模型看的引导）
// ---------------------------------------------------------------------------

const descSessionId = (primary: boolean) =>
  primary
    ? 'Session id from start-session (first line of that result). Required for remote tools. Alias: sessionId.'
    : 'Alias for session_id (same value as start-session returned).';

const descRemotePath = (role: string) =>
  `${role}. Prefer absolute paths. Relative paths resolve against session cwd; ~/... is expanded. Do not use exec+cat/ls for browsing when list-dir/read-file exist.`;

const descLocalPath = (role: string) =>
  `${role}. Absolute path or ~/.... Must stay under home, process cwd, /tmp (or macOS temp), or SSH_MCP_LOCAL_ALLOW_PREFIXES. Symlinks and system paths (/etc, /bin, …) are refused.`;

const descHostId =
  'Host id from manage-host (recommended form: user@hostname). Must match hosts.json entry before start-session.';

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });

function wrapToolError(tool: string, err: unknown, nextStep?: string): never {
  if (err instanceof McpError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  throw new McpError(
    ErrorCode.InternalError,
    `${tool} failed: ${msg}` + (nextStep ? ` Next: ${nextStep}` : ''),
  );
}

function formatHostListLines(
  hosts: Array<{
    id: string;
    host: string;
    port: number;
    username: string;
    password?: string;
    keyPath?: string;
  }>,
): string {
  return hosts
    .map(
      (host) =>
        `id=${host.id} host=${host.host}:${host.port} user=${host.username} auth=${host.password ? 'password' : host.keyPath ? 'key' : 'agent'}`,
    )
    .join('\n');
}

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'SSH MCP Server',
    version: PACKAGE_VERSION,
    capabilities: {
      resources: {},
      tools: {},
    },
  });

  // -----------------------------------------------------------------------
  // Host CRUD（合并为 manage-host，减少工具列表常驻占用；description 仍写全）
  // -----------------------------------------------------------------------

  server.tool(
    'manage-host',
    [
      'Create/list/update/delete SSH host profiles stored in ~/.ssh-mcp/hosts.json (mode 600).',
      'One tool for all host CRUD: set action=list|add|edit|remove.',
      'Typical workflow: manage-host action=list (or add) → start-session → exec / file tools → close-session.',
      'Prefer keyPath or SSH agent over password (passwords are stored in plaintext JSON).',
      'If neither password nor keyPath is set on add, the server uses SSH_AUTH_SOCK agent when available.',
      'Does NOT open a session; call start-session after add. remove does NOT close active sessions — close-session first if needed.',
      'action=list: no other fields required. action=add: requires host_id, host, username. action=edit|remove: requires host_id; edit is partial (only pass fields to change).',
      'After edit, existing sessions keep old credentials until close-session + start-session.',
    ].join(' '),
    {
      action: z
        .enum(['list', 'add', 'edit', 'remove'])
        .describe(
          'Which hosts.json operation: list (show all), add (create), edit (partial update), remove (delete entry).',
        ),
      host_id: z.string().optional().describe(
        'Host id (recommended: user@hostname). Required for add/edit/remove. Used by start-session. Ignored for list.',
      ),
      host: z.string().optional().describe(
        'Hostname or IP. Required for add. Optional for edit. Ignored for list/remove.',
      ),
      port: z.number().int().positive().optional().describe(
        'SSH port (default 22 on add). Optional for edit. Ignored for list/remove.',
      ),
      username: z.string().optional().describe(
        'SSH login username. Required for add. Optional for edit. Ignored for list/remove.',
      ),
      password: z.string().optional().describe(
        'Optional password auth (stored in hosts.json). Prefer keyPath/agent. Used by add/edit only.',
      ),
      keyPath: z.string().optional().describe(
        'Optional private key path (~/.ssh/id_ed25519). Preferred over password. Encrypted keys need SSH_MCP_KEY_PASSPHRASE. Used by add/edit only.',
      ),
    },
    async ({ action, host_id, host, port, username, password, keyPath }) => {
      if (action === 'list') {
        const hosts = await readHosts();
        if (hosts.length === 0) {
          return text(
            'No hosts configured. Next: manage-host action=add with host_id, host, username, and keyPath (preferred) or password.',
          );
        }
        return text(
          formatHostListLines(hosts) +
            '\nNext: start-session with one of the host_id values above.',
        );
      }

      if (!host_id?.trim()) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `host_id is required for action=${action}. Use manage-host action=list to see existing ids.`,
        );
      }
      const id = host_id.trim();

      if (action === 'add') {
        if (!host?.trim() || !username?.trim()) {
          throw new McpError(
            ErrorCode.InvalidParams,
            'action=add requires host_id, host, and username. Optional: port (default 22), keyPath (preferred), password.',
          );
        }
        const hosts = await readHosts();
        if (hosts.some((h) => h.id === id)) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Host '${id}' already exists. Use manage-host action=edit to change it, action=list to inspect, or pick a new host_id.`,
          );
        }
        hosts.push({
          id,
          host: host.trim(),
          port: port && port > 0 ? port : 22,
          username: username.trim(),
          password,
          keyPath,
        });
        await writeHosts(hosts);
        return text(
          `Host '${id}' added (auth=${password ? 'password' : keyPath ? 'key' : 'agent'}). ` +
            `Next: start-session with host_id=${id}`,
        );
      }

      if (action === 'edit') {
        const hosts = await readHosts();
        const target = hosts.find((h) => h.id === id);
        if (!target) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Host '${id}' does not exist. Call manage-host action=list or action=add first.`,
          );
        }
        if (host !== undefined) target.host = host;
        if (port !== undefined) target.port = port;
        if (username !== undefined) target.username = username;
        if (password !== undefined) target.password = password;
        if (keyPath !== undefined) target.keyPath = keyPath;
        await writeHosts(hosts);
        return text(
          `Host '${id}' updated. ` +
            'Existing sessions still use previous credentials — close-session then start-session to reconnect with new settings.',
        );
      }

      // action === 'remove'
      const hosts = await readHosts();
      const next = hosts.filter((h) => h.id !== id);
      if (next.length === hosts.length) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Host '${id}' does not exist. Call manage-host action=list to see valid ids.`,
        );
      }
      await writeHosts(next);
      return text(
        `Host '${id}' removed from hosts.json. ` +
          'Active sessions (if any) were not closed — use list-sessions / close-session.',
      );
    },
  );

  // -----------------------------------------------------------------------
  // Sessions
  // -----------------------------------------------------------------------

  server.tool(
    'start-session',
    [
      'Open a persistent SSH session for a saved host_id and return session_id (first line of the result).',
      'Sessions exist ONLY in this MCP process memory — gone after MCP restart, idle timeout, or close-session.',
      'After network drop, the same session_id auto-reconnects: cwd is restored when possible; exported env/vars are NOT.',
      'Command timeout/stall soft-recovers the shell when possible (keeps session_id); hard disconnect only if shell dies.',
      'Workflow: manage-host action=list → start-session → (exec | read-file | edit-file | …) → close-session when done.',
      'Pass the returned session_id to all subsequent tools.',
    ].join(' '),
    {
      host_id: z.string().describe(descHostId + ' Host to connect.'),
      sessionId: z.string().optional().describe(
        'Optional fixed session id. Usually omit to get a generated UUID. Must not already exist.',
      ),
      session_id: z.string().optional().describe('Alias for sessionId'),
    },
    async ({ host_id, sessionId, session_id }) => {
      let hostConfig;
      try {
        hostConfig = await getHostConfig(host_id);
      } catch (err: any) {
        if (err instanceof McpError) {
          throw new McpError(
            err.code,
            `${err.message}. Next: manage-host action=list or action=add for a valid host_id.`,
          );
        }
        throw err;
      }
      const id = resolveSessionId(sessionId, session_id) ?? randomUUID();
      if (activeSessions.has(id)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Session '${id}' already exists. Use that session_id, or close-session first, or omit sessionId to generate a new one.`,
        );
      }
      const session = await getOrCreateSession(id, host_id, hostConfig, true);
      let cwd = session.getInfo().remoteCwd;
      if (!cwd) {
        try {
          cwd = await session.getRemoteCwd();
        } catch {
          cwd = null;
        }
      }
      return text(
        [
          id,
          `host_id=${host_id}`,
          'state=connected',
          `cwd=${cwd ?? 'n/a'}`,
          'Next: call exec / read-file / list-dir with this session_id. Prefer file tools over exec+cat/sed.',
        ].join('\n'),
      );
    },
  );

  function requireSession(
    session_id?: string,
    sessionId?: string,
  ): { id: string; session: PersistentSession } {
    const id = resolveSessionId(session_id, sessionId);
    if (!id) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'session_id (or sessionId) is required. Get it from start-session (first line of the response).',
      );
    }
    const session = activeSessions.get(id);
    if (!session) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Session '${id}' does not exist. ` +
          'Sessions only live in the current MCP process (idle timeout, close-session, or MCP restart clears them). ' +
          'Next: list-sessions; if empty, start-session again and use the new session_id.',
      );
    }
    return { id, session };
  }

  server.tool(
    'list-sessions',
    [
      'List active SSH sessions in this MCP process (id, host, state, cwd, uptime, reconnects, softRecovers, lastIssue, lastCommand).',
      'state=disconnected means transport dropped but session_id is still valid (next exec auto-reconnects). state=connected is healthy.',
      'lastIssue / recentEvents help diagnose flaky sessions (timeout soft-recover vs hard disconnect).',
      'Empty after MCP restart or if all sessions were closed / idle-expired.',
      'Use to recover a session_id mid-task, or before close-session.',
    ].join(' '),
    {},
    async () => {
      if (activeSessions.size === 0) {
        return text(
          'No active sessions. Next: start-session with a host_id from manage-host action=list (manage-host action=add first if needed).',
        );
      }

      const lines: string[] = [];
      for (const [id, session] of activeSessions.entries()) {
        const info = session.getInfo();
        const uptimeMs = Date.now() - info.createdAt;
        const minutes = Math.floor(uptimeMs / 60000);
        const seconds = Math.floor((uptimeMs % 60000) / 1000);
        const healthyAgo =
          info.lastHealthyAt > 0
            ? `${Math.floor((Date.now() - info.lastHealthyAt) / 1000)}s_ago`
            : 'n/a';
        const recent =
          info.recentEvents.length > 0
            ? info.recentEvents
                .map((e) => `${e.kind}:${e.reason.slice(0, 60)}`)
                .join('|')
            : 'none';
        lines.push(
          [
            `session=${id}`,
            `host_id=${info.hostId}`,
            `host=${info.host}:${info.port}`,
            `user=${info.username}`,
            `state=${info.state}`,
            `cwd=${info.remoteCwd ?? 'n/a'}`,
            `uptime=${minutes}m${seconds}s`,
            `reconnects=${info.reconnectCount}`,
            `softRecovers=${info.softRecoverCount}`,
            `lastHealthy=${healthyAgo}`,
            `lastCommand=${info.lastCommand ?? 'n/a'}`,
            info.lastIssue ? `lastIssue=${info.lastIssue}` : null,
            info.lastDisconnectReason && info.state !== 'connected'
              ? `lastDisconnect=${info.lastDisconnectReason}`
              : null,
            `recentEvents=${recent}`,
          ]
            .filter(Boolean)
            .join(' '),
        );
      }

      return text(
        lines.join('\n') +
          '\nUse session=… value as session_id for exec and file tools. state=disconnected still allows exec (auto-reconnect).',
      );
    },
  );

  server.tool(
    'close-session',
    [
      'Dispose a persistent SSH session and free the remote shell/SFTP connection.',
      'Call when the task on that host is finished. After close, the session_id is invalid — start-session for a new one.',
      'Does not remove the host profile (use manage-host action=remove for that).',
    ].join(' '),
    {
      sessionId: z.string().optional().describe(descSessionId(false)),
      session_id: z.string().optional().describe(descSessionId(true)),
    },
    async ({ sessionId, session_id }) => {
      const { id, session } = requireSession(session_id, sessionId);
      session.dispose('close-session');
      activeSessions.delete(id);
      return text(`Session '${id}' closed. Host profile remains; call start-session to reconnect later.`);
    },
  );

  // -----------------------------------------------------------------------
  // Shell
  // -----------------------------------------------------------------------

  server.tool(
    'exec',
    [
      'Execute a non-interactive shell command on an existing SSH session (like Claude Bash / OpenCode shell).',
      'Prefer specialized tools: read-file/edit-file/write-file for files; glob/grep for search; list-dir for browsing — do NOT use exec+cat/sed/find/rg for those.',
      'NON-INTERACTIVE ONLY: no vim/nano/less/top/watch/passwd/REPLs; no git -i / rebase -i / add -i; no nested ssh.',
      `Default timeout ${DEFAULT_COMMAND_TIMEOUT_MS}ms (max ${MAX_COMMAND_TIMEOUT_MS}ms); idle stall ${DEFAULT_COMMAND_IDLE_STALL_MS}ms with no new output aborts early (often a stuck prompt).`,
      'Shell sets GIT_EDITOR=true, PAGER=cat, DEBIAN_FRONTEND=noninteractive. Use -y / batch / -c one-liners for long installs or scripts.',
      'Non-zero exit codes return as text with [exit_code=N] (session stays open).',
      'Timeout / idle-stall / interactive-prompt: soft-recover (Ctrl-C) keeps the SSH session when the shell still responds; only hard-disconnects if shell is dead.',
      'Before each exec: health check (stream alive + periodic ping). Auto-reconnects if transport dropped (cwd restored when possible; env vars are NOT).',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      command: z.string().describe(
        'Non-interactive shell command (builds, package managers, git without -i, tests). Prefer file/search tools over cat/sed/find. Never use editors, pagers, or git -i.',
      ),
      timeout_ms: z.number().int().positive().optional().describe(
        `Optional timeout in ms (default ${DEFAULT_COMMAND_TIMEOUT_MS}, max ${MAX_COMMAND_TIMEOUT_MS}). Only increase for long non-interactive jobs that still emit progress; not for waiting on prompts.`,
      ),
    },
    async ({ session_id, sessionId, command, timeout_ms }) => {
      const { id, session } = requireSession(session_id, sessionId);
      const sanitizedCommand = sanitizeCommand(command);
      try {
        const { output, exitCode } = await session.execute(sanitizedCommand, {
          timeoutMs: timeout_ms,
        });
        return text(formatCommandResult(output, exitCode));
      } catch (err: any) {
        const info = session.getInfo();
        const diag =
          (info.lastIssue ? ` lastIssue=${info.lastIssue}` : '') +
          (info.state !== 'connected' && info.lastDisconnectReason
            ? ` lastDisconnect=${info.lastDisconnectReason}`
            : '') +
          ` state=${info.state} reconnects=${info.reconnectCount} softRecovers=${info.softRecoverCount}`;
        if (err instanceof McpError) {
          // 保留原错误码，附上 session 诊断，便于 agent 区分 soft-recover 与真 dispose
          throw new McpError(err.code, `${err.message} | session=${id}${diag}`);
        }
        throw new McpError(
          ErrorCode.InternalError,
          `exec failed on session '${id}': ${err?.message ?? err} |${diag}. ` +
            'Next: list-sessions; if missing, start-session again. Prefer non-interactive commands and file tools.',
        );
      }
    },
  );

  // -----------------------------------------------------------------------
  // Files
  // -----------------------------------------------------------------------

  server.tool(
    'read-file',
    [
      'Read a remote text file over SFTP (Claude/OpenCode-style Read). ALWAYS prefer this over exec+cat/head.',
      'Returns numbered lines (N: content). Use offset/limit for large files. Binary/NUL files and oversized files are rejected.',
      'Then use edit-file for small changes, or write-file only when replacing the whole file.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      path: z.string().describe(descRemotePath('Remote file path to read')),
      offset: z.number().int().positive().optional().describe(
        '1-based line number to start from (default 1). Use with limit to page through large files.',
      ),
      limit: z.number().int().positive().optional().describe(
        `Max lines to return (default ${DEFAULT_READ_LINE_LIMIT}). Increase carefully; prefer multiple reads with offset.`,
      ),
    },
    async ({ session_id, sessionId, path, offset, limit }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.readRemoteFile(path, { offset, limit });
        return text(body);
      } catch (err: any) {
        wrapToolError('read-file', err, 'verify path with list-dir/glob; use absolute path; try smaller limit for large files.');
      }
    },
  );

  server.tool(
    'write-file',
    [
      'Write/overwrite an entire remote file over SFTP (Claude/OpenCode-style Write).',
      'Prefer edit-file for small changes to existing files. Prefer this over exec+cat/heredoc.',
      'Creates parent directories by default. For local→remote of existing files/binaries/dirs, prefer upload.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      path: z.string().describe(descRemotePath('Remote file path to create or overwrite')),
      content: z.string().describe(
        'Full file content to write (UTF-8 text). Must be the complete new file, not a patch — use edit-file for patches.',
      ),
      create_dirs: z.boolean().optional().describe(
        'Create parent directories if missing (default true). Set false to fail if parent dir is absent.',
      ),
    },
    async ({ session_id, sessionId, path, content, create_dirs }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.writeRemoteFile(path, content, {
          createDirs: create_dirs,
        });
        return text(body);
      } catch (err: any) {
        wrapToolError('write-file', err, 'check path permissions; prefer edit-file for small edits; use upload for large/binary local files.');
      }
    },
  );

  server.tool(
    'edit-file',
    [
      'Exact string replacement in a remote file over SFTP (Claude/OpenCode-style Edit).',
      'ALWAYS prefer this over write-file when modifying existing files. ALWAYS read-file first so old_string matches exactly (including whitespace).',
      'Fails if old_string is missing or not unique unless replace_all=true. Preserves line endings.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      path: z.string().describe(descRemotePath('Remote file path to edit')),
      old_string: z.string().describe(
        'Exact text to find (must match file contents including indentation). Include surrounding context if the snippet is not unique.',
      ),
      new_string: z.string().describe('Replacement text (must differ from old_string)'),
      replace_all: z.boolean().optional().describe(
        'Replace every occurrence (default false). Use true only when you intentionally want all matches replaced.',
      ),
    },
    async ({ session_id, sessionId, path, old_string, new_string, replace_all }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.editRemoteFile(path, old_string, new_string, replace_all ?? false);
        return text(body);
      } catch (err: any) {
        wrapToolError(
          'edit-file',
          err,
          'read-file again for exact text; add more context to old_string; or set replace_all=true if multiple matches are intended.',
        );
      }
    },
  );

  server.tool(
    'list-dir',
    [
      'List a remote directory over SFTP. Directories end with \'/\'. Prefer this over exec+ls for browsing.',
      'Use before read-file/edit-file when you need to confirm names. Results may be truncated for very large dirs.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      path: z.string().optional().describe(
        'Remote directory path (default: session cwd). Absolute, relative, or ~/... . Use glob for recursive filename search.',
      ),
    },
    async ({ session_id, sessionId, path }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.listRemoteDir(path ?? '.');
        return text(body);
      } catch (err: any) {
        wrapToolError('list-dir', err, 'check that path is a directory; use absolute path or list cwd with path omitted.');
      }
    },
  );

  // -----------------------------------------------------------------------
  // Search
  // -----------------------------------------------------------------------

  server.tool(
    'glob',
    [
      'Find remote files by glob pattern (Claude/OpenCode-style Glob). Prefer this over exec+find.',
      'Uses rg --files when available, else find (basename-only fallback). Skips .git/node_modules by default.',
      'Results truncated by head_limit — narrow pattern/path if truncated.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      pattern: z.string().describe(
        'Glob pattern, e.g. "**/*.ts" or "*.json". Prefer specific patterns to avoid huge result sets.',
      ),
      path: z.string().optional().describe(
        'Directory to search (default: session cwd). Must be a directory. Absolute preferred.',
      ),
      head_limit: z.number().int().positive().optional().describe(
        `Max paths to return (default ${DEFAULT_SEARCH_HEAD_LIMIT}). Raise only if you need more matches.`,
      ),
    },
    async ({ session_id, sessionId, pattern, path, head_limit }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.globRemote({
          pattern,
          path,
          headLimit: head_limit,
        });
        return text(body);
      } catch (err: any) {
        wrapToolError('glob', err, 'ensure path is a directory; simplify pattern; check session with list-sessions.');
      }
    },
  );

  server.tool(
    'grep',
    [
      'Search remote file contents with regex (Claude/OpenCode-style Grep). Prefer this over exec+rg/grep.',
      'Uses ripgrep when available. Output lines: path:line:text. Empty matches return a clear message (not a transport error).',
      'Use include to limit file types (e.g. "*.ts"). Truncated by head_limit.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      pattern: z.string().describe(
        'Regex pattern to search for (ripgrep/grep -E style). Escape carefully for shell-safe patterns.',
      ),
      path: z.string().optional().describe(
        'File or directory to search (default: session cwd). Prefer a narrow path for large repos.',
      ),
      include: z.string().optional().describe(
        'Optional file filter glob, e.g. "*.ts" or "*.{js,ts}". Strongly recommended on large trees.',
      ),
      case_insensitive: z.boolean().optional().describe('Case insensitive search (default false)'),
      head_limit: z.number().int().positive().optional().describe(
        `Max matching lines (default ${DEFAULT_SEARCH_HEAD_LIMIT}). Narrow path/include if truncated.`,
      ),
    },
    async ({ session_id, sessionId, pattern, path, include, case_insensitive, head_limit }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.grepRemote({
          pattern,
          path,
          include,
          caseInsensitive: case_insensitive,
          headLimit: head_limit,
        });
        return text(body);
      } catch (err: any) {
        wrapToolError('grep', err, 'narrow path/include; simplify pattern; verify path with list-dir.');
      }
    },
  );

  // -----------------------------------------------------------------------
  // Transfer
  // -----------------------------------------------------------------------

  server.tool(
    'upload',
    [
      'Upload a local file or directory to the remote host (rsync if available, else SFTP).',
      'Prefer this over write-file for existing local files, binaries, or whole directories.',
      'Local path must be under home, cwd, /tmp (or extras via SSH_MCP_LOCAL_ALLOW_PREFIXES). Size limited by SSH_MCP_MAX_TRANSFER_BYTES.',
      'Directory upload needs recursive=true (default). Symlinks are not followed/uploaded as trees.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      local_path: z.string().describe(descLocalPath('Local source path to upload')),
      remote_path: z.string().describe(descRemotePath('Remote destination path')),
      recursive: z.boolean().optional().describe(
        'When local_path is a directory, must be true (default true). Set false only for single files if your client requires it.',
      ),
    },
    async ({ session_id, sessionId, local_path, remote_path, recursive }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.uploadLocal(local_path, remote_path, {
          recursive: recursive ?? true,
        });
        return text(body);
      } catch (err: any) {
        wrapToolError(
          'upload',
          err,
          'check local allowlist (home/cwd/tmp); set SSH_MCP_LOCAL_ALLOW_PREFIXES if needed; reduce size; use recursive for dirs.',
        );
      }
    },
  );

  server.tool(
    'download',
    [
      'Download a remote file or directory to the local machine (rsync if available, else SFTP).',
      'Pre-checks remote size before transfer; refuses oversized trees. Local destination under allowlist only.',
      'Prefer this over exec+scp/cat for bringing remote artifacts locally. recursive=true for directories (default).',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      remote_path: z.string().describe(descRemotePath('Remote source path to download')),
      local_path: z.string().describe(descLocalPath('Local destination path')),
      recursive: z.boolean().optional().describe(
        'When remote_path is a directory, must be true (default true).',
      ),
    },
    async ({ session_id, sessionId, remote_path, local_path, recursive }) => {
      const { session } = requireSession(session_id, sessionId);
      try {
        const body = await session.downloadRemote(remote_path, local_path, {
          recursive: recursive ?? true,
        });
        return text(body);
      } catch (err: any) {
        wrapToolError(
          'download',
          err,
          'verify remote path exists; check local allowlist; reduce tree size or raise SSH_MCP_MAX_TRANSFER_BYTES if intentional.',
        );
      }
    },
  );

  return server;
}

export async function execSshCommand(hostId: string, command: string, sessionId = 'legacy') {
  const config = await getHostConfig(hostId);
  const session = await getOrCreateSession(sessionId, hostId, config);
  const { output, exitCode } = await session.execute(command);
  if (exitCode !== 0) {
    throw new McpError(
      ErrorCode.InternalError,
      `Error (code ${exitCode}):\n${output}\nNext: fix the remote command; non-zero exit means the shell ran but the command failed.`,
    );
  }
  return {
    content: [{ type: 'text', text: output }],
  };
}
