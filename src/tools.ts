import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  JOB_SESSION_TTL_MS,
  DEFAULT_READ_LINE_LIMIT,
  DEFAULT_SEARCH_HEAD_LIMIT,
  MAX_COMMAND_TIMEOUT_MS,
  PACKAGE_VERSION,
} from './config.js';
import { sanitizeCommand, detectInteractiveCommand } from './command.js';
import { resolveSessionId } from './util.js';
import { formatExecOutputForModel, readTextTail } from './output.js';
import {
  cleanOldJobs,
  getJobLogs,
  getJobStatus,
  killJob,
  launchBackgroundJob,
  listJobMeta,
  readJobMeta,
  waitJob,
  type JobMeta,
} from './jobs.js';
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
      'CRUD SSH host profiles in ~/.ssh-mcp/hosts.json (mode 600). One tool, action=list|add|edit|remove.',
      'add needs host_id, host, username; optional port (22), keyPath (preferred) or password (plaintext). Without either, SSH agent is used if available.',
      'list: no extra fields. edit/remove: host_id required; edit is partial. Does NOT open/close sessions; edited creds apply only to new sessions.',
      'Workflow: manage-host list/add → start-session → exec/file tools → close-session.',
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
      'Open a persistent SSH session for a saved host_id; first result line is session_id.',
      'Sessions live only in this MCP process (lost on MCP restart, idle timeout, close-session). Same session_id auto-reconnects after drop; cwd restored when possible, exported env/vars are NOT.',
      'Pass session_id to all following tools. Workflow: manage-host list → start-session → exec/file tools → close-session.',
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
      'List active sessions: id, host, state, cwd, uptime, reconnects, softRecovers, lastCommand/lastOutcome, lastIssue.',
      'state=disconnected still accepts exec on the same session_id (auto-reconnect). Empty after MCP restart or close/idle dispose.',
      'Use to recover a session_id or inspect flaky sessions.',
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
        // 内部 job 会话不展示给用户，避免干扰
        if (id.startsWith('job:')) continue;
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
            info.lastCommandOutcome ? `lastOutcome=${info.lastCommandOutcome}` : null,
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

      if (lines.length === 0) {
        return text(
          'No active sessions (background jobs are managed with job action=list). Next: start-session with a host_id from manage-host action=list.',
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
      'Dispose a session and free its shell/SFTP connection; session_id becomes invalid. Host profile is kept (use manage-host remove to delete it).',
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
      'Run a non-interactive shell command on a session. Prefer file/search tools over exec+cat/sed/find.',
      'For long/silent/large-log commands (builds, deploys, sleeps, tail-buffered pipes) set background=true: returns job_id immediately and keeps running even if SSH/MCP drops; manage with job tool.',
      'No editors/pagers/REPLs/passwd/nested ssh/git -i; use -y/batch flags. Shell sets GIT_EDITOR=true, PAGER=cat, DEBIAN_FRONTEND=noninteractive.',
      'Foreground timeout default 120s, max 600s: on timeout the command is interrupted (partial output log returned); for longer jobs use background=true or raise timeout_ms. No idle-kill by default. Non-zero exit returns as [exit_code=N] and session stays open.',
      'Output over 64KB/2000 lines is saved to ~/.ssh-mcp/outputs/*.log; result shows summary, head/tail and path. On disconnect same session_id auto-reconnects; a running command has unknown outcome — verify remote state before retrying.',
    ].join(' '),
    {
      session_id: z.string().optional().describe(descSessionId(true)),
      sessionId: z.string().optional().describe(descSessionId(false)),
      command: z.string().describe(
        'Non-interactive shell command (builds, package managers, git without -i, tests). Prefer file/search tools over cat/sed/find. Never use editors, pagers, or git -i.',
      ),
      timeout_ms: z.number().int().positive().optional().describe(
        `Foreground timeout in ms (default ${DEFAULT_COMMAND_TIMEOUT_MS}, max ${MAX_COMMAND_TIMEOUT_MS}). Ignored for background jobs.`,
      ),
      background: z.boolean().optional().describe(
        'Run detached on the remote host and return job_id immediately (recommended for long/silent/large-output commands). Manage with job tool.',
      ),
    },
    async ({ session_id, sessionId, command, timeout_ms, background }) => {
      const { id, session } = requireSession(session_id, sessionId);
      const sanitizedCommand = sanitizeCommand(command);
      if (background) {
        const interactive = detectInteractiveCommand(sanitizedCommand);
        if (interactive) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Refusing interactive command: ${interactive}. ` +
              'Background jobs are non-interactive too. Use file tools or non-interactive flags (-y/--batch).',
          );
        }
        try {
          const meta = await launchBackgroundJob({
            session,
            hostId: session.getInfo().hostId,
            sessionId: id,
            command: sanitizedCommand,
          });
          return text(
            `job_id=${meta.jobId}\nstate=started\nlog=${meta.logPath}\n` +
              'Next: job action=status|logs|wait|kill with this job_id. The job keeps running even if the session drops.',
          );
        } catch (err: any) {
          wrapToolError('exec(background)', err, 'check session with list-sessions; verify remote cwd/permissions.');
        }
      }
      try {
        const result = await session.execute(sanitizedCommand, {
          timeoutMs: timeout_ms,
        });
        return text(
          await formatExecOutputForModel({
            output: result.output,
            exitCode: result.exitCode,
            outputFile: result.outputFile,
            outputBytes: result.outputBytes,
            outputLines: result.outputLines,
            label: 'exec',
          }),
        );
      } catch (err: any) {
        const info = session.getInfo();
        const diag =
          (info.lastIssue ? ` lastIssue=${info.lastIssue}` : '') +
          (info.state !== 'connected' && info.lastDisconnectReason
            ? ` lastDisconnect=${info.lastDisconnectReason}`
            : '') +
          ` state=${info.state} reconnects=${info.reconnectCount} softRecovers=${info.softRecoverCount}`;
        const continueHint = info.disposed
          ? `session=${id} was disposed — call start-session again.`
          : `session=${id} is still registered — next call with the same session_id auto-reconnects. ` +
            'If the command was running, its outcome is unknown: verify remote state before retrying. ' +
            'For long commands use background=true.';
        if (err instanceof McpError) {
          // 保留原错误码，附上 session 诊断，便于 agent 区分 soft-recover 与真 dispose
          throw new McpError(err.code, `${err.message} | session=${id}${diag}. ${continueHint}`);
        }
        throw new McpError(
          ErrorCode.InternalError,
          `exec failed on session '${id}': ${err?.message ?? err} |${diag}. ${continueHint}`,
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
      'Read a remote text file over SFTP; returns numbered lines (N: content). Prefer this over exec+cat/head.',
      'Use offset/limit to page large files. Rejects binary/oversized files. Use edit-file for small changes, write-file only for full replacement.',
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
      'Write/overwrite an entire remote text file over SFTP, creating parent dirs by default. Existing files are written in place (preserves inode/mode, safe for single-file bind mounts). Prefer edit-file for small edits; use upload for existing local/binary files or dirs.',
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
      'Exact string replacement in a remote file over SFTP. Read-file first so old_string matches exactly incl. whitespace.',
      'Fails if old_string is missing or not unique unless replace_all=true. Preserves line endings, inode and mode (in-place write, safe for single-file Docker bind mounts). Prefer over write-file for existing files.',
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
      'List a remote directory over SFTP (directories end with /). Defaults to session cwd; may truncate large dirs. Prefer over exec+ls; use glob for recursive search.',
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
      'Find remote files by glob pattern (e.g. **/*.ts). Prefer over exec+find. Uses rg --files else find; skips .git/node_modules.',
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
      'Search remote file contents by regex (ripgrep/grep -E style); output path:line:text. Prefer over exec+rg/grep.',
      'Use path/include/head_limit to narrow; empty matches return a message, not an error.',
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
      'Upload a local file/dir to remote (rsync if available, else SFTP). Prefer over write-file for existing local files, binaries, or dirs.',
      'Local source must be under home, cwd, /tmp (extras via SSH_MCP_LOCAL_ALLOW_PREFIXES); size capped by SSH_MCP_MAX_TRANSFER_BYTES. Directories need recursive=true (default); symlinks not followed.',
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
      'Download a remote file/dir to local (rsync if available, else SFTP), pre-checking remote size. Prefer over exec+scp/cat.',
      'Local destination must be under home, cwd, /tmp (or allowlist prefixes); size capped by SSH_MCP_MAX_TRANSFER_BYTES. Directories need recursive=true (default).',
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

  // -----------------------------------------------------------------------
  // Background jobs
  // -----------------------------------------------------------------------

  async function resolveJobSession(meta: JobMeta): Promise<PersistentSession> {
    const internalId = `job:${meta.hostId}`;
    const existing = activeSessions.get(internalId);
    if (existing) return existing;
    const config = await getHostConfig(meta.hostId);
    return await getOrCreateSession(internalId, meta.hostId, config, false, JOB_SESSION_TTL_MS);
  }

  server.tool(
    'job',
    [
      'Manage jobs from exec background=true. Detached on remote host; survives SSH drops and MCP restarts (metadata in ~/.ssh-mcp/jobs).',
      'action: status (state/exit_code/pid), logs (tail lines), wait (block until exit/timeout_ms, default 120s; does not kill on timeout), kill (stop process group), list (saved jobs), clean (remove jobs older than older_than_days, default 7).',
      'job_id required except list/clean. Prefer wait for <2min; for longer use status/logs polling.',
    ].join(' '),
    {
      action: z
        .enum(['status', 'logs', 'wait', 'kill', 'list', 'clean'])
        .describe('Operation to perform on background job(s).'),
      job_id: z.string().optional().describe('Job id returned by exec background=true. Required except list/clean.'),
      older_than_days: z.number().int().positive().optional().describe(
        'For action=clean: remove jobs older than this many days (default 7). Deletes local metadata and remote job dir/logs.',
      ),
      lines: z.number().int().positive().optional().describe(
        'For action=logs: number of trailing log lines (default 80, max 1000).',
      ),
      timeout_ms: z.number().int().positive().optional().describe(
        'For action=wait: max wait in ms (default 120000, max 600000). Returns still-running on timeout; does not kill the job.',
      ),
    },
    async ({ action, job_id, lines, timeout_ms, older_than_days }) => {
      if (action === 'clean') {
        const days = older_than_days ?? 7;
        const { cleaned, failed } = await cleanOldJobs(resolveJobSession, days);
        if (cleaned.length === 0 && failed.length === 0) {
          return text(`No saved jobs older than ${days} day(s) to clean.`);
        }
        const parts = [
          `Cleaned ${cleaned.length} job(s) older than ${days} day(s)` +
            (cleaned.length ? `: ${cleaned.join(', ')}` : '') +
            '.',
        ];
        if (failed.length > 0) {
          parts.push(
            `Failed ${failed.length}: ` +
              failed.map((f) => `${f.jobId} (${f.reason.slice(0, 100)})`).join('; '),
          );
        }
        return text(parts.join('\n'));
      }
      if (action === 'list') {
        const metas = await listJobMeta();
        if (metas.length === 0) {
          return text('No saved background jobs. Start one with exec background=true.');
        }
        const rows: string[] = [];
        for (const meta of metas) {
          let statusText = 'unknown';
          try {
            const session = await resolveJobSession(meta);
            const st = await getJobStatus(session, meta);
            statusText =
              st.state === 'exited'
                ? `exited exit_code=${st.exitCode}`
                : st.state === 'running'
                  ? `running pid=${st.pid ?? '?'}`
                  : `dead pid=${st.pid ?? '?'}`;
          } catch (err: any) {
            statusText = `status_unavailable (${err?.message ?? err})`;
          }
          rows.push(
            `job_id=${meta.jobId} host_id=${meta.hostId} state=${statusText} log=${meta.logPath} cmd=${meta.command.slice(0, 100)}`,
          );
        }
        return text(rows.join('\n') + '\nNext: job action=status|logs|wait|kill with a job_id.');
      }

      if (!job_id?.trim()) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `job_id is required for action=${action}. Use job action=list to see saved jobs.`,
        );
      }
      const meta = await readJobMeta(job_id.trim());
      let session: PersistentSession;
      try {
        session = await resolveJobSession(meta);
      } catch (err: any) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Cannot reach host '${meta.hostId}' for job '${meta.jobId}': ${err?.message ?? err}. ` +
            'Check manage-host action=list (host profile must still exist).',
        );
      }

      try {
        if (action === 'status') {
          const st = await getJobStatus(session, meta);
          return text(
            `job_id=${meta.jobId}\nhost_id=${meta.hostId}\nstate=${st.state}` +
              (st.exitCode !== null ? `\nexit_code=${st.exitCode}` : '') +
              (st.pid !== null ? `\npid=${st.pid}` : '') +
              `\nlog=${meta.logPath}`,
          );
        }
        if (action === 'logs') {
          const logResult = await getJobLogs(session, meta, lines ?? 80);
          return text(
            await formatExecOutputForModel({
              output: logResult.output,
              exitCode: logResult.exitCode,
              outputFile: logResult.outputFile,
              outputBytes: logResult.outputBytes,
              outputLines: logResult.outputLines,
              label: `job-${meta.jobId}`,
            }),
          );
        }
        if (action === 'wait') {
          const waitMs = Math.min(timeout_ms ?? 120_000, 600_000);
          const { status: st, timedOut } = await waitJob(session, meta, waitMs);
          if (timedOut) {
            return text(
              `job_id=${meta.jobId}\nstate=still_running waited_ms=${waitMs}\n` +
                `log=${meta.logPath}\nNext: job action=wait (or logs) again with the same job_id.`,
            );
          }
          const logResult = await getJobLogs(session, meta, 40);
          const logs = logResult.outputFile
            ? await readTextTail(logResult.outputFile, 40)
            : logResult.output;
          return text(
            `job_id=${meta.jobId}\nstate=${st.state}` +
              (st.exitCode !== null ? `\nexit_code=${st.exitCode}` : '') +
              `\n--- last 40 log lines ---\n${logs}`,
          );
        }
        // kill
        const msg = await killJob(session, meta);
        return text(`job_id=${meta.jobId}\n${msg}\nNext: job action=status or wait to confirm exit.`);
      } catch (err: any) {
        wrapToolError(`job(${action})`, err, 'check list-sessions and job action=list; verify host connectivity.');
      }
    },
  );

  return server;
}

export async function execSshCommand(hostId: string, command: string, sessionId = 'legacy') {
  const config = await getHostConfig(hostId);
  const session = await getOrCreateSession(sessionId, hostId, config);
  const result = await session.execute(command);
  const { output, exitCode } = result;
  if (exitCode !== 0) {
    throw new McpError(
      ErrorCode.InternalError,
      `Error (code ${exitCode}):\n${output}\nNext: fix the remote command; non-zero exit means the shell ran but the command failed.`,
    );
  }
  return {
    content: [
      {
        type: 'text',
        text: await formatExecOutputForModel({
          output: result.output,
          exitCode: result.exitCode,
          outputFile: result.outputFile,
          outputBytes: result.outputBytes,
          outputLines: result.outputLines,
          label: 'exec',
        }),
      },
    ],
  };
}
