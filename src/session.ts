import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ClientChannel, ConnectConfig, SFTPWrapper, Stats as SftpStats } from 'ssh2';
import SSH2Module from 'ssh2';
const { Client: SSHClient } = SSH2Module as typeof import('ssh2');
import { mkdir, readdir, lstat, stat, rm, rename as renameAsync } from 'fs/promises';
import {
  existsSync,
  mkdirSync,
  openSync,
  writeSync,
  closeSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  createReadStream,
  createWriteStream,
} from 'fs';
import {
  posix as pathPosix,
  dirname as pathDirname,
  basename as pathBasename,
  join as pathJoin,
} from 'path';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';

import {
  DEFAULT_COMMAND_IDLE_STALL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_FILE_READ_BYTES,
  DEFAULT_MAX_FILE_WRITE_BYTES,
  DEFAULT_MAX_LIST_DIR_ENTRIES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_INLINE_OUTPUT_BYTES,
  OUTPUTS_DIR,
  DEFAULT_MAX_TRANSFER_BYTES,
  DEFAULT_READ_LINE_LIMIT,
  DEFAULT_SEARCH_HEAD_LIMIT,
  DEFAULT_SESSION_TTL_MS,
  MAX_COMMAND_TIMEOUT_MS,
  SHELL_READY_TIMEOUT_MS,
  SHELL_HEALTH_PING_TIMEOUT_MS,
  SHELL_HEALTH_PING_INTERVAL_MS,
  SHELL_SOFT_RECOVER_WAIT_MS,
  MAX_CONNECT_BACKOFF_MS,
  expandPath,
  log,
  sleep,
} from './config.js';
import {
  shellSingleQuote,
  buildRemoteGlobCommand,
  buildRemoteGrepCommand,
  formatGlobResult,
  formatGrepResult,
  detectInteractiveCommand,
  detectInteractivePrompt,
  buildShellNonInteractiveInit,
  buildTrackedCommand,
} from './command.js';
import { applyExactEdit, formatReadOutput } from './file-edit.js';
import { joinRemotePath, normalizeRemotePath } from './remote-path.js';
import { assertLocalPathAllowed, measureLocalTree, pathExists } from './local-path.js';
import { formatBytes, hasBinary, runProcess, stripTerminalNoise } from './util.js';
import { readHosts } from './hosts.js';
import { rsyncStrictHostKeyArgs } from './known-hosts.js';
import { pruneOutputLogs } from './output.js';

export const activeSessions = new Map<string, PersistentSession>();

type SessionState = 'connecting' | 'connected' | 'disconnected' | 'disposed';

/** 断线/软恢复事件（供 list-sessions 与排障） */
export type SessionStabilityEvent = {
  at: number;
  kind: 'hard' | 'soft';
  reason: string;
};

/**
 * 超时/stall 中断后，是否应硬断 transport。
 * 供单测与策略文档共用：stream 死或 ping 失败 → hard；否则 keep（soft）。
 */
export function softRecoverOutcome(input: {
  streamAlive: boolean;
  pingOk: boolean;
}): 'keep' | 'hard' {
  if (!input.streamAlive) return 'hard';
  if (!input.pingOk) return 'hard';
  return 'keep';
}

/**
 * 是否应在本条 exec 前做主动 ping。
 * lastHealthyAt=0 表示从未确认健康（应 ping）；间隔内则跳过。
 */
export function shouldPingBeforeExec(
  lastHealthyAt: number,
  now: number,
  intervalMs: number,
): boolean {
  if (lastHealthyAt <= 0) return true;
  return now - lastHealthyAt >= intervalMs;
}

const DISCONNECT_HISTORY_MAX = 8;

/** rsync 传输结果：ok / 跳过（不可用或认证不支持）/ 失败（保留真实原因） */
export type RsyncAttemptResult =
  | { ok: true }
  | { ok: false; skipped: boolean; reason: string };

/** 构造 rsync upload 参数；通过 --rsync-path 先创建远端父目录，不依赖 SFTP */
export function buildRsyncUploadArgs(options: {
  sshCmd: string;
  localPath: string;
  remotePath: string;
  dest: string;
  isDir: boolean;
}): string[] {
  const src = options.isDir
    ? (options.localPath.endsWith('/') ? options.localPath : options.localPath + '/')
    : options.localPath;
  const parent = pathPosix.dirname(options.remotePath);
  const rsyncPath =
    parent && parent !== '.' && parent !== '/'
      ? `mkdir -p -- ${shellSingleQuote(parent)} && rsync`
      : 'rsync';
  const args = ['-az', '--timeout=60'];
  if (rsyncPath !== 'rsync') {
    args.push('--rsync-path', rsyncPath);
  }
  args.push('-e', options.sshCmd, src, options.dest);
  return args;
}

export function buildTransferTooLargeMessage(actualBytes: number, maxBytes: number): string {
  return (
    `Transfer too large (${formatBytes(actualBytes)}). Max is ${formatBytes(maxBytes)} ` +
    `(SSH_MCP_MAX_TRANSFER_BYTES=${maxBytes}). Raise SSH_MCP_MAX_TRANSFER_BYTES (bytes) ` +
    'in the MCP server environment and restart, or split the transfer into smaller parts.'
  );
}

function summarizeProcessError(stderr: string, stdout: string): string {
  const text = (stderr.trim() || stdout.trim()).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > 600 ? text.slice(-600) : text;
}

type PendingCommand = {
  resolve: (result: {
    output: string;
    exitCode: number;
    outputFile?: string;
    spilled?: boolean;
    outputBytes?: number;
    outputLines?: number;
  }) => void;
  reject: (error: Error) => void;
  marker: string;
  command: string;
  startedAt: number;
  lastOutputAt: number;
  /** 本命令的无输出停滞阈值（ms）；0 表示关闭独立 stall */
  stallMs: number;
  timer: NodeJS.Timeout | null;
  stallTimer: NodeJS.Timeout | null;
  /** 大输出落本地日志：超过内联阈值后启用 */
  spoolPath: string | null;
  spoolFd: number | null;
  totalOutputBytes: number;
};

type PingWait = {
  marker: string;
  resolve: (ok: boolean) => void;
  timer: NodeJS.Timeout;
};

export class PersistentSession {
  private conn: InstanceType<typeof SSHClient> | null = null;
  private shell: ClientChannel | null = null;
  private sftp: SFTPWrapper | null = null;
  private sftpPromise: Promise<SFTPWrapper> | null = null;
  private buffer = '';
  private pendingCommand: PendingCommand | null = null;
  private inactivityTimer: NodeJS.Timeout | null = null;
  private state: SessionState = 'disconnected';
  private connectPromise: Promise<void> | null = null;
  /** 文件操作互斥，避免并发读写同一 session 踩状态 */
  private fileOpChain: Promise<void> = Promise.resolve();
  /** shell 命令串行队列（含 cwd 初始化与 exec/glob/grep） */
  private shellOpChain: Promise<void> = Promise.resolve();
  /** 递增代数，忽略旧连接的迟到 close/error 事件 */
  private connectionGeneration = 0;
  private readonly createdAt = Date.now();
  private lastCommand: string | null = null;
  /** 最后一条命令的结果状态（completed/timed_out/outcome_unknown/...），便于断线后判断 */
  private lastCommandOutcome: string | null = null;
  private lastCommandExitCode: number | null = null;
  private lastDisconnectReason: string | null = null;
  /** 最近一次稳定性相关问题（即使已 soft-recover / 已重连也保留，便于排障） */
  private lastIssue: string | null = null;
  private reconnectCount = 0;
  private softRecoverCount = 0;
  private consecutiveConnectFailures = 0;
  private shellReady = false;
  /** 最近一次 shell 健康确认时间（命令成功完成或 ping 成功） */
  private lastHealthyAt = 0;
  /** 超时/stall 后的软恢复进行中；下一条命令会 await */
  private softRecoverPromise: Promise<void> | null = null;
  /** 主动 ping 等待（不走 pendingCommand） */
  private pingWait: PingWait | null = null;
  private readonly stabilityEvents: SessionStabilityEvent[] = [];
  /** 远端工作目录（绝对路径），相对路径解析基准 */
  private remoteCwd: string | null = null;
  /** 断线前记住的 cwd，重连后尝试 cd 回去 */
  private preferredCwd: string | null = null;

  constructor(
    private readonly id: string,
    private readonly hostId: string,
    private readonly config: ConnectConfig,
    private readonly idleTtlMs = DEFAULT_SESSION_TTL_MS,
    private readonly defaultCommandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    private readonly maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    private readonly maxFileReadBytes = DEFAULT_MAX_FILE_READ_BYTES,
    private readonly maxFileWriteBytes = DEFAULT_MAX_FILE_WRITE_BYTES,
    private readonly maxTransferBytes = DEFAULT_MAX_TRANSFER_BYTES,
    private readonly onDispose?: (id: string) => void,
  ) {}

  getInfo() {
    return {
      id: this.id,
      hostId: this.hostId,
      host: this.config.host ?? 'unknown',
      port: this.config.port ?? 22,
      username: this.config.username ?? 'unknown',
      createdAt: this.createdAt,
      lastCommand: this.lastCommand,
      lastCommandOutcome: this.lastCommandOutcome,
      lastCommandExitCode: this.lastCommandExitCode,
      state: this.state,
      lastDisconnectReason: this.lastDisconnectReason,
      lastIssue: this.lastIssue,
      reconnectCount: this.reconnectCount,
      softRecoverCount: this.softRecoverCount,
      lastHealthyAt: this.lastHealthyAt,
      recentEvents: this.stabilityEvents.slice(-5),
      remoteCwd: this.remoteCwd,
      disposed: this.state === 'disposed',
    };
  }

  /** 读当前状态（避免 TS 在 await 后对 this.state 的错误收窄） */
  private currentState(): SessionState {
    return this.state;
  }

  /** 是否已连接且 PTY stream 仍可写 */
  private isFullyConnected(): boolean {
    return (
      this.currentState() === 'connected' &&
      Boolean(this.conn) &&
      Boolean(this.shell) &&
      this.shellReady &&
      this.isShellStreamAlive()
    );
  }

  /** 文件/shell 操作前等待软恢复结束，避免与 Ctrl-C/ping 踩同一条 shell */
  private async awaitSoftRecoverIfNeeded(): Promise<void> {
    if (this.softRecoverPromise) {
      await this.softRecoverPromise;
    }
  }

  async ensureConnected(): Promise<void> {
    if (this.currentState() === 'disposed') {
      throw new McpError(
        ErrorCode.InternalError,
        `Session ${this.id} has been disposed` +
          (this.lastDisconnectReason ? ` (reason: ${this.lastDisconnectReason})` : '') +
          '. Please start-session again.',
      );
    }

    // 状态仍是 connected，但 stream 已僵死 → 先记断线再走重连
    if (this.currentState() === 'connected' && this.conn && this.shell && this.shellReady) {
      if (this.isShellStreamAlive()) {
        return;
      }
      this.markDisconnected(
        'shell stream dead while state=connected',
        undefined,
        this.conn,
        this.shell,
      );
    }

    // 并发连接共用同一次 openConnection
    if (this.connectPromise) {
      try {
        await this.connectPromise;
      } catch {
        // 下面统一用状态判断；失败原因在 lastDisconnectReason
      }
      if (this.isFullyConnected()) {
        return;
      }
      // 连接刚建好 stream 就挂了：记断线后继续走本函数后续重连
      if (this.currentState() === 'connected' && !this.isShellStreamAlive()) {
        this.markDisconnected(
          'shell stream dead right after connect',
          undefined,
          this.conn,
          this.shell,
        );
      }
      // 若仍有进行中的连接（极端：上一次刚结束又有人发起），再等一轮
      if (this.connectPromise) {
        try {
          await this.connectPromise;
        } catch {
          // ignore
        }
        if (this.isFullyConnected()) {
          return;
        }
      }
      if (this.isFullyConnected()) {
        return;
      }
      // 没有可复用连接时，继续往下 openConnection（不要在这里直接 throw，
      // 否则「等别人 connect 失败」的调用方永远没有自己的重试机会）
    }

    // 连续失败时短退避，避免 Agent 重试把远端打爆
    if (this.consecutiveConnectFailures > 0) {
      const delay = Math.min(
        500 * 2 ** (this.consecutiveConnectFailures - 1),
        MAX_CONNECT_BACKOFF_MS,
      );
      log('info', 'Reconnect backoff', {
        session: this.id,
        failures: this.consecutiveConnectFailures,
        delayMs: delay,
      });
      await sleep(delay);
      if (this.currentState() === 'disposed') {
        throw new McpError(ErrorCode.InternalError, `Session ${this.id} disposed during reconnect backoff`);
      }
    }

    const isReconnect = this.reconnectCount > 0 || this.lastDisconnectReason != null;
    this.connectPromise = this.openConnection();
    try {
      await this.connectPromise;
      this.consecutiveConnectFailures = 0;
      if (isReconnect) {
        this.reconnectCount += 1;
        log('info', 'SSH session reconnected', {
          session: this.id,
          hostId: this.hostId,
          reconnectCount: this.reconnectCount,
        });
      }
    } catch (err) {
      this.consecutiveConnectFailures += 1;
      throw err;
    } finally {
      this.connectPromise = null;
    }
  }

  private openConnection(): Promise<void> {
    this.state = 'connecting';
    this.shellReady = false;
    // 使旧连接事件失效，再拆掉旧句柄
    this.connectionGeneration += 1;
    const generation = this.connectionGeneration;
    this.detachTransport({ rejectPending: false, clearIdleTimer: false });

    return new Promise<void>((resolve, reject) => {
      const conn = new SSHClient();
      this.conn = conn;
      let settled = false;
      let readyTimer: NodeJS.Timeout | null = null;

      const isCurrent = () =>
        this.connectionGeneration === generation && this.conn === conn && this.state !== 'disposed';

      const clearReadyTimer = () => {
        if (readyTimer) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
      };

      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearReadyTimer();
        reject(err);
      };

      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearReadyTimer();
        resolve();
      };

      const fail = (err: Error) => {
        if (settled) return;
        if (!isCurrent()) {
          settleReject(err);
          return;
        }
        this.lastDisconnectReason = err.message || 'connection error';
        log('error', 'SSH connection failed', {
          session: this.id,
          host: this.config.host,
          reason: this.lastDisconnectReason,
        });
        this.markDisconnected(this.lastDisconnectReason, err, conn, null);
        settleReject(err);
      };

      // dispose / 换代时 conn.end 会触发 close；此处保证 Promise 一定会结束
      const abortIfStale = (reason: string) => {
        if (settled) return;
        if (isCurrent() && this.state !== 'disposed') return;
        settleReject(new Error(reason));
      };

      const finishReady = (mode: 'marker' | 'timeout') => {
        if (settled || !isCurrent()) {
          abortIfStale('SSH connection superseded while waiting for shell ready');
          return;
        }
        // 丢掉初始化噪声，保证首条命令输出干净
        this.buffer = '';
        this.shellReady = true;
        this.state = 'connected';
        this.lastDisconnectReason = null;
        this.lastHealthyAt = Date.now();
        this.resetInactivityTimer();
        log('info', 'SSH session connected', {
          session: this.id,
          hostId: this.hostId,
          host: this.config.host,
          port: this.config.port ?? 22,
          reconnectCount: this.reconnectCount,
          readyMode: mode,
        });
        settleResolve();
        // 连接就绪后再异步解析/恢复 cwd，避免在 openConnection Promise 内 await 自己造成死锁
        void this.postConnectCwdSetup().catch((err) => {
          log('warn', 'Failed to resolve/restore remote cwd', {
            session: this.id,
            reason: err instanceof Error ? err.message : String(err),
          });
        });
      };

      conn.once('ready', () => {
        if (!isCurrent()) {
          abortIfStale('SSH connection superseded before ready');
          return;
        }
        conn.shell({ term: 'xterm', rows: 40, cols: 120 }, (err, stream) => {
          if (!isCurrent()) {
            abortIfStale('SSH connection superseded while opening shell');
            return;
          }
          if (err) {
            fail(err);
            return;
          }

          this.shell = stream;
          stream.setEncoding('utf8');

          const readyMarker = `__MCP_READY__${randomUUID()}__`;

          stream.on('data', (data: string) => {
            if (!isCurrent() || this.shell !== stream) return;
            this.appendOutput(data);
            if (!this.shellReady) {
              const idx = this.buffer.indexOf(readyMarker);
              if (idx !== -1) {
                this.buffer = this.buffer.slice(idx + readyMarker.length).replace(/^\r?\n/, '');
                finishReady('marker');
              }
              return;
            }
            this.processPending();
          });
          stream.stderr?.on('data', (data: string) => {
            if (!isCurrent() || this.shell !== stream) return;
            this.appendOutput(data);
            if (this.shellReady) {
              this.processPending();
            }
          });
          stream.on('close', () => {
            if (!isCurrent() || this.shell !== stream) return;
            this.markDisconnected('shell closed', undefined, conn, stream);
          });

          // 非交互环境 + 降噪 prompt，对齐 Claude GIT_EDITOR=true / DEBIAN_FRONTEND 思路
          stream.write(buildShellNonInteractiveInit());
          stream.write(`printf '%s\\n' '${readyMarker}'\n`);

          readyTimer = setTimeout(() => {
            if (!this.shellReady && isCurrent()) {
              log('warn', 'Shell ready marker timeout; proceeding anyway', {
                session: this.id,
                timeoutMs: SHELL_READY_TIMEOUT_MS,
              });
              finishReady('timeout');
            }
          }, SHELL_READY_TIMEOUT_MS);
        });
      });

      conn.on('error', (err: Error) => {
        if (!isCurrent()) {
          abortIfStale(err.message || 'SSH connection error after supersede');
          return;
        }
        if (!settled) {
          fail(err);
          return;
        }
        this.markDisconnected(err.message || 'ssh connection error', undefined, conn, this.shell);
      });

      conn.on('end', () => {
        if (!isCurrent()) {
          abortIfStale('SSH connection ended after supersede');
          return;
        }
        if (!settled) {
          fail(new Error('SSH connection ended before ready'));
          return;
        }
        this.markDisconnected('connection ended', undefined, conn, this.shell);
      });

      conn.on('close', () => {
        if (!isCurrent()) {
          abortIfStale('SSH connection closed after supersede');
          return;
        }
        if (!settled) {
          fail(new Error('SSH connection closed before ready'));
          return;
        }
        this.markDisconnected('connection closed', undefined, conn, this.shell);
      });

      try {
        conn.connect(this.config);
      } catch (err: any) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 清理当前命令的本地落盘临时文件（成功完成时保留为输出日志） */
  private cleanupCommandSpool(pending: PendingCommand, removeFile: boolean): void {
    if (pending.spoolFd !== null) {
      try {
        closeSync(pending.spoolFd);
      } catch {
        // ignore
      }
      pending.spoolFd = null;
    }
    if (removeFile && pending.spoolPath) {
      try {
        unlinkSync(pending.spoolPath);
      } catch {
        // ignore
      }
      pending.spoolPath = null;
    }
  }

  /** 命令输出超过内联阈值后，同步流式写入本地 .log，避免内存膨胀与断会话 */
  private spoolPendingOutput(data: string): void {
    const pending = this.pendingCommand;
    if (!pending) return;
    pending.totalOutputBytes += Buffer.byteLength(data, 'utf8');
    if (!pending.spoolPath && pending.totalOutputBytes > DEFAULT_MAX_INLINE_OUTPUT_BYTES) {
      try {
        mkdirSync(OUTPUTS_DIR, { recursive: true, mode: 0o700 });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeId = this.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
        const file = pathJoin(
          OUTPUTS_DIR,
          `exec-${stamp}-${safeId}-${randomUUID().slice(0, 8)}.log`,
        );
        const fd = openSync(file, 'w', 0o600);
        if (this.buffer) writeSync(fd, this.buffer);
        pending.spoolPath = file;
        pending.spoolFd = fd;
        void pruneOutputLogs();
      } catch (err) {
        log('warn', 'Failed to create local output log; keep in-memory buffer', {
          session: this.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (pending.spoolFd !== null) {
      try {
        writeSync(pending.spoolFd, data);
      } catch {
        // ignore 写盘失败，保留内存缓冲
      }
    }
  }

  private cleanCommandOutput(raw: string, marker: string): string {
    const output = raw.replace(/\r/g, '');
    return stripTerminalNoise(output)
      .split('\n')
      .filter((line) => !line.includes(marker) && !/^\s*printf\s+/.test(line))
      .join('\n')
      .replace(/\s+$/, '');
  }

  /**
   * 追加远端输出：大输出流式落本地日志；小输出保留内存。
   * 不再因为输出超过上限而中断命令或重置会话。
   */
  private appendOutput(data: string): void {
    if (this.pendingCommand) {
      this.spoolPendingOutput(data);
    }
    this.buffer += data;

    // 主动健康 ping 的完成标记（不走 pendingCommand）
    if (this.pingWait) {
      const idx = this.buffer.indexOf(this.pingWait.marker);
      if (idx !== -1) {
        const wait = this.pingWait;
        this.pingWait = null;
        clearTimeout(wait.timer);
        this.buffer = this.buffer.slice(idx + wait.marker.length).replace(/^\r?\n/, '');
        this.lastHealthyAt = Date.now();
        wait.resolve(true);
        return;
      }
    }

    if (this.pendingCommand) {
      this.pendingCommand.lastOutputAt = Date.now();
      // 输出到达后重置停滞计时（沿用本命令的 stallMs；0 表示不启用 stall）
      if (this.pendingCommand.stallMs > 0) {
        this.armStallTimer(this.pendingCommand.stallMs);
      }
      // 检测密码/确认等交互提示，尽快失败而不是干等 timeout
      const prompt = detectInteractivePrompt(this.buffer);
      if (prompt) {
        this.handleInteractiveStall(prompt);
        return;
      }
      // 已落盘的输出无需在内存长期保留，只留尾部用于 marker/prompt 检测
      if (this.pendingCommand.spoolPath && this.buffer.length > 512 * 1024) {
        this.buffer = this.buffer.slice(-256 * 1024);
      }
    }
  }

  /** 串行执行 shell 命令，避免并发 exec 与 cwd 初始化互相踩 */
  private async withShellOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.shellOpChain.then(fn, fn);
    this.shellOpChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async execute(
    command: string,
    options?: { timeoutMs?: number; allowInteractive?: boolean },
  ): Promise<{
    output: string;
    exitCode: number;
    outputFile?: string;
    spilled?: boolean;
    outputBytes?: number;
    outputLines?: number;
  }> {
    return this.withShellOp(() => this.executeNow(command, options));
  }

  private async executeNow(
    command: string,
    options?: { timeoutMs?: number; allowInteractive?: boolean },
  ): Promise<{
    output: string;
    exitCode: number;
    outputFile?: string;
    spilled?: boolean;
    outputBytes?: number;
    outputLines?: number;
  }> {
    await this.awaitSoftRecoverIfNeeded();
    await this.ensureConnected();
    await this.ensureShellHealthy();

    if (!this.shell || !this.shellReady) {
      throw new McpError(ErrorCode.InternalError, 'SSH shell not ready');
    }
    if (this.pendingCommand) {
      // 正常应由 withShellOp 串行化；此处兜底
      throw new McpError(
        ErrorCode.InternalError,
        'Another command is still running in this session. Wait for it to finish or close-session and start a new one.',
      );
    }

    // 静态拦截常见交互式命令，避免干等到整段 timeout
    if (!options?.allowInteractive) {
      const interactive = detectInteractiveCommand(command);
      if (interactive) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Refusing interactive command: ${interactive}. ` +
            'MCP exec is non-interactive. Use file tools, flags like -y/--batch, or rewrite as a one-shot command.',
        );
      }
    }

    this.lastCommand = command;
    this.resetInactivityTimer();
    // 丢掉重连/上一条命令残留，避免污染本次输出
    this.buffer = '';

    // 与 OpenCode 一致：默认 2min，单次调用可放大，但封顶 MAX_COMMAND_TIMEOUT_MS
    let timeoutMs = options?.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs
      : this.defaultCommandTimeoutMs;
    if (timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
      log('warn', 'Command timeout clamped to max', {
        session: this.id,
        requested: timeoutMs,
        max: MAX_COMMAND_TIMEOUT_MS,
      });
      timeoutMs = MAX_COMMAND_TIMEOUT_MS;
    }
    const stallMs =
      DEFAULT_COMMAND_IDLE_STALL_MS > 0 && DEFAULT_COMMAND_IDLE_STALL_MS < timeoutMs
        ? DEFAULT_COMMAND_IDLE_STALL_MS
        : 0;

    const token = randomUUID();
    const marker = `__MCP_DONE__${token}__`;
    const rcVar = `__mcp_rc_${token.replace(/-/g, '').slice(0, 12)}`;
    const shell = this.shell;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handleCommandTimeout(command, timeoutMs);
      }, timeoutMs);

      const now = Date.now();
      this.pendingCommand = {
        marker,
        command,
        startedAt: now,
        lastOutputAt: now,
        stallMs,
        timer,
        stallTimer: null,
        spoolPath: null,
        spoolFd: null,
        totalOutputBytes: 0,
        resolve,
        reject,
      };
      if (stallMs > 0) {
        this.armStallTimer(stallMs);
      }

      // 命令与完成标记必须一次性写入同一个复合语句，避免留在 PTY 输入队列被命令吞掉
      const trackedCommand = buildTrackedCommand(command, marker, rcVar);
      shell.write(trackedCommand, (err) => {
        if (err) {
          this.rejectPending(err);
          return;
        }
        if (this.shell !== shell) {
          this.rejectPending(new Error('SSH shell changed while writing command'));
          return;
        }
      });
    });
  }

  dispose(reason = 'manual dispose'): void {
    if (this.state === 'disposed') {
      return;
    }
    log('info', 'Disposing session', { session: this.id, hostId: this.hostId, reason });
    this.state = 'disposed';
    this.shellReady = false;
    this.lastDisconnectReason = reason;
    this.lastIssue = reason;
    this.connectionGeneration += 1;
    if (this.pingWait) {
      clearTimeout(this.pingWait.timer);
      const wait = this.pingWait;
      this.pingWait = null;
      wait.resolve(false);
    }
    this.detachTransport({ rejectPending: true, clearIdleTimer: true });
    this.onDispose?.(this.id);
  }

  /**
   * 空闲计时：有 pending 命令时顺延，避免长命令被当空闲杀掉。
   */
  private resetInactivityTimer(): void {
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    if (this.state === 'disposed') {
      return;
    }

    this.inactivityTimer = setTimeout(() => {
      if (this.pendingCommand) {
        log('info', 'Idle timer deferred: command still running', {
          session: this.id,
          command: this.pendingCommand.command.slice(0, 120),
        });
        this.resetInactivityTimer();
        return;
      }
      this.dispose(`idle timeout after ${this.idleTtlMs}ms`);
    }, this.idleTtlMs);
  }

  private processPending(): void {
    if (!this.pendingCommand) {
      return;
    }

    const { marker, resolve } = this.pendingCommand;

    // 只接受「marker + 纯数字退出码 + 换行」。
    // 若 stty -echo 失效，shell 会回显 printf '...marker%d\n' 命令本身，
    // 其中 marker 后面是字面量 %d 而非数字——绝不能当成命令已完成。
    let searchFrom = 0;
    while (true) {
      const markerIndex = this.buffer.indexOf(marker, searchFrom);
      if (markerIndex === -1) {
        return;
      }

      const afterMarker = this.buffer.slice(markerIndex + marker.length);
      const exitMatch = afterMarker.match(/^(\d+)(?:\r?\n)/);
      if (!exitMatch) {
        // 不是合法完成行（可能是回显的 printf 模板），继续往后找
        searchFrom = markerIndex + marker.length;
        continue;
      }

      const exitCode = Number.parseInt(exitMatch[1]!, 10);
      const safeExitCode = Number.isNaN(exitCode) ? 0 : exitCode;
      const remaining = afterMarker.slice(exitMatch[0].length);
      const rawBufferBeforeMarker = this.buffer;
      const pending = this.pendingCommand;
      this.buffer = remaining;
      this.clearPendingTimer();
      this.pendingCommand = null;
      this.lastCommandOutcome = `completed (exit=${exitCode})`;
      this.lastCommandExitCode = safeExitCode;

      if (pending.spoolPath) {
        const spoolPath = pending.spoolPath;
        this.cleanupCommandSpool(pending, false);
        // 大输出：异步流式清理，不整文件读入内存；完成后 resolve
        void this.finalizeSpilledOutput(spoolPath, marker)
          .then((meta) => {
            resolve({
              output: '',
              exitCode: safeExitCode,
              outputFile: spoolPath,
              spilled: true,
              outputBytes: meta.bytes,
              outputLines: meta.lines,
            });
          })
          .catch((err) => {
            log('warn', 'Streaming output cleanup failed; keeping raw log', {
              session: this.id,
              reason: err instanceof Error ? err.message : String(err),
            });
            resolve({
              output: '',
              exitCode: safeExitCode,
              outputFile: spoolPath,
              spilled: true,
            });
          })
          .finally(() => {
            this.lastHealthyAt = Date.now();
            this.resetInactivityTimer();
          });
        return;
      }

      const finalOutput = this.cleanCommandOutput(
        rawBufferBeforeMarker.slice(0, markerIndex).replace(/\r/g, ''),
        marker,
      );
      resolve({
        output: finalOutput,
        exitCode: safeExitCode,
      });
      this.lastHealthyAt = Date.now();
      this.resetInactivityTimer();
      return;
    }
  }

  /**
   * 流式清理大输出日志：逐行去终端噪声/标记行，限制空行，写临时文件后 rename。
   * 不把整文件读入内存；返回清理后的字节数和行数。
   */
  private async finalizeSpilledOutput(
    rawPath: string,
    marker: string,
  ): Promise<{ bytes: number; lines: number }> {
    const tmpPath = `${rawPath}.clean-tmp-${randomUUID().slice(0, 8)}`;
    const rs = createReadStream(rawPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    const ws = createWriteStream(tmpPath, { mode: 0o600 });
    const decoder = new StringDecoder('utf8');
    let carry = '';
    let started = false;
    let pendingBlank = 0;
    let pendingChunk = '';
    let totalBytes = 0;
    let totalLines = 0;

    const writePending = async () => {
      if (!pendingChunk) return;
      const chunk = pendingChunk;
      pendingChunk = '';
      totalBytes += Buffer.byteLength(chunk, 'utf8');
      if (!ws.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onError = (err: Error) => {
            cleanup();
            reject(err);
          };
          const cleanup = () => {
            ws.off('drain', onDrain);
            ws.off('error', onError);
          };
          ws.once('drain', onDrain);
          ws.once('error', onError);
        });
      }
    };

    const handleLine = async (rawLine: string) => {
      const line = rawLine
        .replace(/\r/g, '')
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
        .replace(/^\s*>\s*$/, '');
      if (line.includes(marker) || /^\s*printf\s+/.test(line)) return;
      if (!started) {
        if (line === '') return;
        started = true;
        pendingChunk += line;
        totalLines += 1;
        return;
      }
      if (line === '') {
        if (pendingBlank < 1) pendingBlank += 1;
        return;
      }
      pendingChunk += '\n';
      if (pendingBlank > 0) {
        pendingChunk += '\n';
        totalLines += 1;
        pendingBlank = 0;
      }
      pendingChunk += line;
      totalLines += 1;
      if (pendingChunk.length >= 64 * 1024) {
        await writePending();
      }
    };

    try {
      for await (const chunk of rs) {
        const text = carry + (typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer));
        const lines = text.split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) {
          await handleLine(line);
        }
      }
      if (carry) await handleLine(carry);
      await writePending();
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        ws.once('error', onError);
        ws.end(() => {
          ws.off('error', onError);
          resolve();
        });
      });
      await renameAsync(tmpPath, rawPath);
      return { bytes: totalBytes, lines: totalLines };
    } catch (err) {
      try {
        ws.destroy();
      } catch {
        // ignore
      }
      try {
        rs.destroy();
      } catch {
        // ignore
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private handleCommandTimeout(command: string, timeoutMs: number): void {
    if (!this.pendingCommand || this.pendingCommand.command !== command) {
      return;
    }

    const elapsed = Date.now() - this.pendingCommand.startedAt;
    log('warn', 'Command timed out', {
      session: this.id,
      elapsedMs: elapsed,
      timeoutMs,
      command: command.slice(0, 120),
    });

    this.lastCommandOutcome = `timed_out (${timeoutMs}ms, interrupted; remote outcome unknown)`;
    const partial = this.pendingCommand ? this.capturePartialOutput(this.pendingCommand) : null;
    const partialNote = partial
      ? ` Partial output saved: ${partial.path}\n--- last partial lines ---\n${partial.tail}`
      : '';
    const err = new McpError(
      ErrorCode.InternalError,
      `Command timed out after ${timeoutMs}ms: ${command.slice(0, 200)}. ` +
        'Shell will try soft-recover (Ctrl-C) without tearing down the SSH session when possible. ' +
        'If the command is long-running and not waiting for interactive input, retry with a larger timeout_ms ' +
        `(max ${MAX_COMMAND_TIMEOUT_MS}ms), or use background=true. Prefer non-interactive flags (-y, -c, batch mode) or file tools.` +
        partialNote,
    );
    this.rejectPending(err, Boolean(partial));
    this.scheduleSoftRecover(`command timeout: ${command.slice(0, 80)}`);
  }

  private rejectPending(error: Error, preserveOutput = false): void {
    if (!this.pendingCommand) {
      return;
    }
    this.clearPendingTimer();
    const pending = this.pendingCommand;
    if (pending.spoolPath || pending.spoolFd !== null) {
      this.cleanupCommandSpool(pending, !preserveOutput);
    }
    this.pendingCommand = null;
    pending.reject(error);
  }

  /** 超时/中断时保存已产生的部分输出到本地日志；返回路径和末尾摘要 */
  private capturePartialOutput(
    pending: PendingCommand,
  ): { path: string; tail: string } | null {
    if (pending.spoolFd !== null) {
      try {
        closeSync(pending.spoolFd);
      } catch {
        // ignore
      }
      pending.spoolFd = null;
    }
    let raw = '';
    const existingPath = pending.spoolPath;
    if (existingPath) {
      try {
        raw = readFileSync(existingPath, 'utf8');
      } catch {
        raw = this.buffer;
      }
    } else {
      raw = this.buffer;
    }
    const cleaned = this.cleanCommandOutput(raw, pending.marker);
    if (!cleaned.trim()) {
      if (existingPath) {
        try {
          unlinkSync(existingPath);
        } catch {
          // ignore
        }
        pending.spoolPath = null;
      }
      return null;
    }
    let path = existingPath;
    if (path) {
      try {
        writeFileSync(path, cleaned, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // ignore
      }
    } else {
      path = this.writePartialOutputLog(cleaned);
    }
    const lines = cleaned.split('\n');
    const tail = lines.slice(-40).join('\n');
    return { path, tail: tail.length > 4000 ? tail.slice(-4000) : tail };
  }

  private writePartialOutputLog(content: string): string {
    mkdirSync(OUTPUTS_DIR, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeId = this.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
    const file = pathJoin(
      OUTPUTS_DIR,
      `exec-interrupted-${stamp}-${safeId}-${randomUUID().slice(0, 8)}.log`,
    );
    writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
    void pruneOutputLogs();
    return file;
  }

  private clearPendingTimer(): void {
    if (this.pendingCommand?.timer) {
      clearTimeout(this.pendingCommand.timer);
      this.pendingCommand.timer = null;
    }
    if (this.pendingCommand?.stallTimer) {
      clearTimeout(this.pendingCommand.stallTimer);
      this.pendingCommand.stallTimer = null;
    }
  }

  /** 无新输出停滞计时：交互式卡死时比整段 command timeout 更快失败 */
  private armStallTimer(stallMs: number): void {
    if (!this.pendingCommand) return;
    if (this.pendingCommand.stallTimer) {
      clearTimeout(this.pendingCommand.stallTimer);
      this.pendingCommand.stallTimer = null;
    }
    // stallMs 过小无意义；至少 5s
    const ms = Math.max(5_000, stallMs);
    this.pendingCommand.stallTimer = setTimeout(() => {
      this.handleIdleStall(ms);
    }, ms);
  }

  private handleIdleStall(stallMs: number): void {
    if (!this.pendingCommand) return;
    const idleFor = Date.now() - this.pendingCommand.lastOutputAt;
    // 若期间其实有输出（timer 竞态），重新 arm
    if (idleFor < stallMs - 50) {
      this.armStallTimer(stallMs - idleFor);
      return;
    }
    const cmd = this.pendingCommand.command;
    log('warn', 'Command idle stall (no output)', {
      session: this.id,
      idleMs: idleFor,
      stallMs,
      command: cmd.slice(0, 120),
    });
    try {
      this.shell?.write('\x03');
    } catch {
      // ignore
    }
    this.lastCommandOutcome = `idle_stalled (${stallMs}ms, interrupted; remote outcome unknown)`;
    const stallPending = this.pendingCommand;
    const partial = stallPending ? this.capturePartialOutput(stallPending) : null;
    const partialNote = partial
      ? ` Partial output saved: ${partial.path}\n--- last partial lines ---\n${partial.tail}`
      : '';
    const err = new McpError(
      ErrorCode.InternalError,
      `Command produced no output for ${stallMs}ms and appears stuck ` +
        `(often an interactive prompt). Partial output may be incomplete. ` +
        `Command: ${cmd.slice(0, 200)}. ` +
        'Shell will try soft-recover (Ctrl-C) without tearing down the SSH session when possible. ' +
        'Use non-interactive flags, file tools, or pass a larger timeout_ms / SSH_MCP_COMMAND_IDLE_STALL_MS.' +
        partialNote,
    );
    this.rejectPending(err, Boolean(partial));
    this.scheduleSoftRecover(`command idle stall: ${cmd.slice(0, 80)}`);
  }

  private handleInteractiveStall(promptLabel: string): void {
    if (!this.pendingCommand) return;
    const cmd = this.pendingCommand.command;
    log('warn', 'Interactive prompt detected in command output', {
      session: this.id,
      prompt: promptLabel,
      command: cmd.slice(0, 120),
    });
    this.lastCommandOutcome = `interactive_prompt (${promptLabel}, interrupted; remote outcome unknown)`;
    const intPending = this.pendingCommand;
    const partial = intPending ? this.capturePartialOutput(intPending) : null;
    const partialNote = partial
      ? ` Partial output saved: ${partial.path}\n--- last partial lines ---\n${partial.tail}`
      : '';
    const err = new McpError(
      ErrorCode.InvalidParams,
      `Detected interactive prompt (${promptLabel}) while running: ${cmd.slice(0, 200)}. ` +
        'MCP exec cannot answer prompts. Shell will try soft-recover (Ctrl-C). ' +
        'Use non-interactive flags (-y, DEBIAN_FRONTEND=noninteractive), ' +
        'file tools, or avoid editors/pagers/REPLs.' +
        partialNote,
    );
    this.rejectPending(err, Boolean(partial));
    this.scheduleSoftRecover(`interactive prompt: ${promptLabel}`);
  }

  // -----------------------------------------------------------------------
  // 稳定性：探活 / 软恢复 / 事件记录
  // -----------------------------------------------------------------------

  private pushStabilityEvent(kind: 'hard' | 'soft', reason: string): void {
    this.stabilityEvents.push({ at: Date.now(), kind, reason });
    if (this.stabilityEvents.length > DISCONNECT_HISTORY_MAX) {
      this.stabilityEvents.splice(0, this.stabilityEvents.length - DISCONNECT_HISTORY_MAX);
    }
  }

  /** PTY stream 是否仍可写（比 state 字段更贴近真实情况） */
  private isShellStreamAlive(): boolean {
    const shell = this.shell;
    if (!shell || !this.shellReady) return false;
    // ssh2 ClientChannel 继承 Node Duplex
    if (shell.destroyed || shell.writableEnded || !shell.writable) return false;
    return true;
  }

  /**
   * 执行前健康检查：stream 死了就重连；空闲较久则主动 ping。
   */
  private async ensureShellHealthy(): Promise<void> {
    if (this.currentState() === 'disposed') {
      throw new McpError(ErrorCode.InternalError, `Session ${this.id} has been disposed`);
    }

    if (!this.isShellStreamAlive() || this.currentState() !== 'connected') {
      if (this.currentState() === 'connected') {
        this.markDisconnected(
          'shell unhealthy before exec',
          undefined,
          this.conn,
          this.shell,
        );
      }
      await this.ensureConnected();
      return;
    }

    const now = Date.now();
    if (!shouldPingBeforeExec(this.lastHealthyAt, now, SHELL_HEALTH_PING_INTERVAL_MS)) {
      return;
    }

    const idleMs = this.lastHealthyAt > 0 ? now - this.lastHealthyAt : null;
    log('info', 'Shell health ping before exec', {
      session: this.id,
      idleMs,
    });
    const ok = await this.pingShell(SHELL_HEALTH_PING_TIMEOUT_MS);
    if (ok) {
      return;
    }

    log('warn', 'Shell health ping failed; reconnecting', { session: this.id });
    this.markDisconnected(
      'shell health ping failed',
      undefined,
      this.conn,
      this.shell,
    );
    await this.ensureConnected();
  }

  /** 向 shell 写 printf 标记，确认 PTY 仍响应 */
  private pingShell(timeoutMs: number): Promise<boolean> {
    if (!this.isShellStreamAlive() || this.pendingCommand || this.pingWait) {
      return Promise.resolve(false);
    }

    const shell = this.shell!;
    const marker = `__MCP_PING__${randomUUID()}__`;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (this.pingWait?.marker === marker) {
          this.pingWait = null;
        }
        clearTimeout(timer);
        resolve(ok);
      };

      const timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);

      this.pingWait = {
        marker,
        timer,
        resolve: (ok) => {
          finish(ok);
        },
      };

      // 丢掉旧噪声，只等本次 marker
      this.buffer = '';
      try {
        shell.write(`printf '%s\\n' '${marker}'\n`, (err) => {
          if (err) {
            finish(false);
          }
        });
      } catch {
        finish(false);
      }
    });
  }

  /** 超时/stall/交互提示后调度软恢复（不阻塞 reject 返回给调用方） */
  private scheduleSoftRecover(reason: string): void {
    this.lastIssue = reason;
    const prev = this.softRecoverPromise;
    const run = (prev ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.trySoftRecoverShell(reason))
      .finally(() => {
        if (this.softRecoverPromise === run) {
          this.softRecoverPromise = null;
        }
      });
    this.softRecoverPromise = run;
  }

  /**
   * 尽量用 Ctrl-C 打断并保留 SSH/shell；只有 stream 已死或 ping 失败才 hard disconnect。
   * 这是相对 skill「每条命令独立 channel」的折中：少拆连接，降低「跑几条就断」的体感。
   */
  private async trySoftRecoverShell(reason: string): Promise<void> {
    if (this.state === 'disposed') {
      return;
    }

    // 已经 hard 断线：事件已在 markDisconnected 记过，这里不再重复记 hard
    if (this.currentState() === 'disconnected' || !this.shell) {
      this.lastIssue = reason;
      return;
    }

    if (!this.isShellStreamAlive()) {
      this.markDisconnected(reason, undefined, this.conn, this.shell);
      return;
    }

    log('info', 'Shell soft-recover: sending Ctrl-C', {
      session: this.id,
      reason: reason.slice(0, 160),
    });

    try {
      // 只发一次 Ctrl-C，避免空格/回车误触或打断已回到提示符的 shell
      this.shell.write('\x03');
    } catch {
      this.markDisconnected(`${reason} (interrupt write failed)`, undefined, this.conn, this.shell);
      return;
    }

    await sleep(SHELL_SOFT_RECOVER_WAIT_MS);

    // await 后重新读 state，避免 TS 窄化导致误判
    const afterWait = this.currentState();
    if (afterWait === 'disposed' || afterWait === 'disconnected') {
      return;
    }

    // 清掉超时命令残留输出（含迟到的 DONE marker）
    this.buffer = '';

    if (!this.isShellStreamAlive()) {
      this.markDisconnected(`${reason} (shell died after interrupt)`, undefined, this.conn, this.shell);
      return;
    }

    const pingOk = await this.pingShell(SHELL_HEALTH_PING_TIMEOUT_MS);
    if (softRecoverOutcome({ streamAlive: true, pingOk }) === 'hard') {
      this.markDisconnected(
        `${reason} (shell unresponsive after interrupt)`,
        undefined,
        this.conn,
        this.shell,
      );
      return;
    }

    // ping 成功后的迟到输出也丢掉，避免污染下一条命令
    this.buffer = '';
    this.softRecoverCount += 1;
    this.lastIssue = `soft-recovered: ${reason}`;
    this.pushStabilityEvent('soft', reason);
    this.resetInactivityTimer();
    log('info', 'Shell soft-recovered; session kept open', {
      session: this.id,
      softRecoverCount: this.softRecoverCount,
      reason: reason.slice(0, 160),
    });
  }

  /**
   * 标记断开但保留 session id，下次 ensureConnected 可自动重连。
   * 与 dispose 不同：dispose 会从 activeSessions 移除。
   */
  private markDisconnected(
    reason: string,
    pendingError?: Error,
    sourceConn: InstanceType<typeof SSHClient> | null = null,
    sourceShell: ClientChannel | null = null,
  ): void {
    if (this.state === 'disposed') {
      return;
    }

    // 忽略过期连接的迟到事件，避免拆掉正在建立的新连接
    if (sourceConn && this.conn && sourceConn !== this.conn) {
      return;
    }
    if (sourceShell && this.shell && sourceShell !== this.shell) {
      return;
    }

    if (this.state === 'disconnected' && !this.conn && !this.shell) {
      if (this.pendingCommand) {
        this.rejectPending(pendingError ?? new Error(`SSH session closed: ${reason}`));
      }
      return;
    }

    const previous = this.state;
    this.lastDisconnectReason = reason;
    this.lastIssue = reason;
    this.pushStabilityEvent('hard', reason);
    this.shellReady = false;

    // 取消进行中的 ping
    if (this.pingWait) {
      clearTimeout(this.pingWait.timer);
      const wait = this.pingWait;
      this.pingWait = null;
      wait.resolve(false);
    }

    // 记住断线前 cwd，重连后尝试恢复；当前 remoteCwd 先清空
    if (this.remoteCwd) {
      this.preferredCwd = this.remoteCwd;
    }
    this.remoteCwd = null;
    if (previous === 'connected' || previous === 'connecting') {
      log('warn', 'SSH session disconnected', {
        session: this.id,
        hostId: this.hostId,
        reason,
        hadPending: Boolean(this.pendingCommand),
      });
    }

    // 在 detachTransport 清空 buffer 前保存部分输出
    let pendingToReject: { err: Error; preserved: boolean } | null = null;
    if (this.pendingCommand) {
      this.lastCommandOutcome = `outcome_unknown (disconnected: ${reason})`;
      const partial = this.capturePartialOutput(this.pendingCommand);
      const partialNote = partial
        ? ` Partial output saved: ${partial.path}\n--- last partial lines ---\n${partial.tail}`
        : '';
      const baseError =
        pendingError ??
        new Error(
          `SSH connection closed while command was running: ${reason}. ` +
            'Command outcome is unknown; check remote state before retrying.',
        );
      const err = partialNote ? new Error(`${baseError.message}${partialNote}`) : baseError;
      pendingToReject = { err, preserved: Boolean(partial) };
    }

    this.state = 'disconnected';
    this.connectionGeneration += 1;
    this.detachTransport({ rejectPending: false, clearIdleTimer: false });

    if (pendingToReject) {
      this.rejectPending(pendingToReject.err, pendingToReject.preserved);
    }

    // 断线后仍计空闲，超时则彻底 dispose，避免僵尸泄漏
    this.resetInactivityTimer();
  }

  /**
   * 拆掉底层连接/shell，不改业务 state（由调用方决定 disconnected 或 disposed）。
   */
  private detachTransport(options: { rejectPending: boolean; clearIdleTimer: boolean }): void {
    if (options.clearIdleTimer && this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }

    const shell = this.shell;
    const sftp = this.sftp;
    const conn = this.conn;
    this.shell = null;
    this.sftp = null;
    this.sftpPromise = null;
    this.conn = null;
    this.buffer = '';
    this.shellReady = false;

    if (sftp) {
      try {
        sftp.removeAllListeners();
        sftp.end();
      } catch {
        // ignore
      }
    }

    if (shell) {
      try {
        shell.removeAllListeners();
        shell.end();
      } catch {
        // ignore
      }
    }

    if (conn) {
      try {
        conn.removeAllListeners();
        conn.end();
      } catch {
        // ignore
      }
    }

    if (options.rejectPending && this.pendingCommand) {
      this.rejectPending(new Error('SSH session closed'));
    }
  }

  // -----------------------------------------------------------------------
  // 文件操作（SFTP，对齐 Claude/OpenCode 的 read/write/edit/list 语义）
  // -----------------------------------------------------------------------

  /** 串行执行文件操作，避免并发读写冲突 */
  private async withFileOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.fileOpChain.then(fn, fn);
    this.fileOpChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureSftp(): Promise<SFTPWrapper> {
    // soft-recover 可能 hard-disconnect 并拆掉 conn；文件操作前先等它结束
    await this.awaitSoftRecoverIfNeeded();
    await this.ensureConnected();
    if (this.sftp) {
      return this.sftp;
    }
    if (this.sftpPromise) {
      return this.sftpPromise;
    }
    if (!this.conn) {
      throw new McpError(ErrorCode.InternalError, 'SSH connection not ready for SFTP');
    }

    const conn = this.conn;
    const generation = this.connectionGeneration;
    this.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.sftpPromise = null;
        reject(new Error('SFTP open timed out after 15000ms'));
      }, 15_000);

      conn.sftp((err, sftp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.sftpPromise = null;
        if (this.connectionGeneration !== generation || this.conn !== conn) {
          reject(new Error('SFTP open aborted: connection changed'));
          return;
        }
        if (err) {
          const raw = err instanceof Error ? err.message : String(err);
          const hint = /subsystem/i.test(raw)
            ? ' (remote sshd likely does not enable "Subsystem sftp" in sshd_config; enable it for file tools/download, while upload can still use key/agent rsync)'
            : '';
          reject(new Error(`SFTP unavailable: ${raw}${hint}`));
          return;
        }
        this.sftp = sftp;
        sftp.on('close', () => {
          if (this.sftp === sftp) {
            this.sftp = null;
          }
        });
        sftp.on('end', () => {
          if (this.sftp === sftp) {
            this.sftp = null;
          }
        });
        resolve(sftp);
      });
    });

    return this.sftpPromise;
  }

  private async refreshRemoteCwd(): Promise<string> {
    // 优先用 shell pwd（反映真实 shell cwd）；SFTP realpath('.') 通常是登录目录
    try {
      const { output, exitCode } = await this.execute('pwd', { timeoutMs: 15_000 });
      if (exitCode === 0) {
        const line = output.trim().split('\n').filter(Boolean).pop();
        if (line && line.startsWith('/')) {
          this.remoteCwd = normalizeRemotePath(line);
          this.preferredCwd = this.remoteCwd;
          return this.remoteCwd;
        }
      }
    } catch {
      // fall through
    }

    try {
      const sftp = await this.ensureSftp();
      const home = await this.sftpRealpath(sftp, '.');
      if (home) {
        this.remoteCwd = normalizeRemotePath(home);
        this.preferredCwd = this.remoteCwd;
        return this.remoteCwd;
      }
    } catch {
      // fall through
    }

    this.remoteCwd = '/';
    return this.remoteCwd;
  }

  /** 连接成功后：解析 cwd，并在有 preferredCwd 时尝试恢复 */
  private async postConnectCwdSetup(): Promise<void> {
    await this.refreshRemoteCwd();
    if (
      this.preferredCwd &&
      this.remoteCwd &&
      this.preferredCwd !== this.remoteCwd
    ) {
      const target = this.preferredCwd;
      try {
        const { exitCode } = await this.execute(
          `cd ${shellSingleQuote(target)} && pwd`,
          { timeoutMs: 15_000 },
        );
        if (exitCode === 0) {
          this.remoteCwd = target;
          log('info', 'Restored remote cwd after reconnect', {
            session: this.id,
            cwd: target,
          });
        }
      } catch (err: any) {
        log('warn', 'Failed to restore preferred cwd', {
          session: this.id,
          preferred: target,
          reason: err?.message ?? String(err),
        });
      }
    }
  }

  async getRemoteCwd(): Promise<string> {
    if (this.remoteCwd) return this.remoteCwd;
    return this.refreshRemoteCwd();
  }

  /**
   * 运行只读探测命令（glob/grep）。exit 非 0 时仍返回 stdout（rg/grep 无匹配常为 1）。
   */
  private async runSearchCommand(
    command: string,
    timeoutMs = 60_000,
  ): Promise<{ output: string; exitCode: number }> {
    const result = await this.execute(command, { timeoutMs });
    return result;
  }

  async globRemote(options: {
    pattern: string;
    path?: string;
    headLimit?: number;
  }): Promise<string> {
    const pattern = options.pattern?.trim();
    if (!pattern) {
      throw new McpError(ErrorCode.InvalidParams, 'pattern is required');
    }
    const limit = options.headLimit && options.headLimit > 0
      ? Math.min(options.headLimit, 5000)
      : DEFAULT_SEARCH_HEAD_LIMIT;

    const root = await this.resolveRemotePath(options.path?.trim() || '.');
    // 确认 root 是目录（SFTP）；不是则报错
    try {
      const sftp = await this.ensureSftp();
      const st = await this.sftpStat(sftp, root);
      if (!st.isDirectory()) {
        throw new McpError(ErrorCode.InvalidParams, `glob path must be a directory: ${root}`);
      }
    } catch (err) {
      if (err instanceof McpError) throw err;
      throw new McpError(ErrorCode.InvalidParams, `Directory not found: ${root}`);
    }

    const cmd = buildRemoteGlobCommand(root, pattern, limit);
    const { output } = await this.runSearchCommand(cmd);
    const paths = output
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('('));
    // 去重保序
    const unique = [...new Set(paths)].slice(0, limit);
    const header = `path=${root} pattern=${JSON.stringify(pattern)} count=${unique.length}`;
    return `${header}\n${formatGlobResult(unique, limit)}`;
  }

  async grepRemote(options: {
    pattern: string;
    path?: string;
    include?: string;
    caseInsensitive?: boolean;
    headLimit?: number;
  }): Promise<string> {
    const pattern = options.pattern;
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, 'pattern is required');
    }
    const limit = options.headLimit && options.headLimit > 0
      ? Math.min(options.headLimit, 5000)
      : DEFAULT_SEARCH_HEAD_LIMIT;

    const root = await this.resolveRemotePath(options.path?.trim() || '.');
    const cmd = buildRemoteGrepCommand({
      pattern,
      root,
      include: options.include,
      caseInsensitive: options.caseInsensitive,
      headLimit: limit,
    });
    const { output } = await this.runSearchCommand(cmd);
    const matches = output
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.trim().length > 0)
      .slice(0, limit);
    return formatGrepResult(matches, pattern, limit);
  }

  /** 解析用户传入的远端路径为绝对路径 */
  async resolveRemotePath(input: string): Promise<string> {
    const raw = input.trim();
    if (!raw) {
      throw new McpError(ErrorCode.InvalidParams, 'path is required');
    }

    // ~ 展开：用 SFTP realpath 更准；远端没有 SFTP subsystem 时回退到 shell 的 $HOME
    if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~')) {
      let home: string | null = null;
      try {
        const sftp = await this.ensureSftp();
        // OpenSSH 扩展优先；否则 realpath 对 ~ 可能无效，手动拼 home
        try {
          if (typeof (sftp as any).ext_openssh_expandPath === 'function') {
            const expanded = await new Promise<string>((resolve, reject) => {
              (sftp as any).ext_openssh_expandPath(raw, (err: Error | undefined, abs: string) => {
                if (err) reject(err);
                else resolve(abs);
              });
            });
            if (raw === '~') return normalizeRemotePath(expanded);
            if (raw.startsWith('~/')) return joinRemotePath(expanded, raw.slice(2));
          }
        } catch {
          // fall through to sftp realpath
        }
        home = await this.sftpRealpath(sftp, '.');
      } catch {
        // SFTP 不可用（例如 sshd 未启用 subsystem）；尝试 shell
        try {
          const { output, exitCode } = await this.execute('printf "%s\\n" "$HOME"', {
            timeoutMs: 10_000,
          });
          if (exitCode === 0) {
            const line = output.trim().split('\n').filter(Boolean).pop();
            if (line && line.startsWith('/')) {
              home = line;
            }
          }
        } catch {
          // ignore，下面统一报错
        }
      }
      if (home) {
        if (raw === '~') return normalizeRemotePath(home);
        if (raw.startsWith('~/')) return joinRemotePath(home, raw.slice(2));
      }
      // ~user/... 无扩展时无法可靠解析
      throw new McpError(
        ErrorCode.InvalidParams,
        `Cannot expand path '${raw}'. Use absolute path or ~/...`,
      );
    }

    if (raw.startsWith('/')) {
      return normalizeRemotePath(raw);
    }

    const cwd = await this.getRemoteCwd();
    return joinRemotePath(cwd, raw);
  }

  /**
   * SFTP 回调包装：超时 + 连接代际校验，避免断线后 Promise 永久挂起。
   */
  /**
   * SFTP 回调包装：超时 + 连接代际校验，避免断线后 Promise 永久挂起。
   */
  private sftpCall<T>(
    label: string,
    run: (sftp: SFTPWrapper, done: (err: Error | null | undefined, value?: T) => void) => void,
    timeoutMs = 30_000,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const sftp = this.sftp;
      if (!sftp) {
        reject(new Error(`SFTP not ready for ${label}`));
        return;
      }
      const generation = this.connectionGeneration;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // 超时后丢弃可能已坏掉的 sftp 句柄
        if (this.sftp === sftp) {
          this.sftp = null;
        }
        reject(new Error(`SFTP ${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finish = (err: Error | null | undefined, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.connectionGeneration !== generation || this.sftp !== sftp) {
          reject(new Error(`SFTP ${label} aborted: connection changed`));
          return;
        }
        if (err) reject(err);
        else resolve(value as T);
      };

      try {
        run(sftp, finish);
      } catch (err: any) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sftpRealpath(_sftp: SFTPWrapper, p: string): Promise<string> {
    return this.sftpCall('realpath', (client, done) => {
      client.realpath(p, (err, absPath) => done(err, absPath));
    });
  }

  private sftpStat(_sftp: SFTPWrapper, p: string): Promise<SftpStats> {
    return this.sftpCall('stat', (client, done) => {
      client.stat(p, (err, stats) => done(err, stats));
    });
  }

  private sftpReadFile(_sftp: SFTPWrapper, p: string): Promise<Buffer> {
    return this.sftpCall('readFile', (client, done) => {
      client.readFile(p, (err, data) => done(err, data as unknown as Buffer));
    }, 60_000);
  }

  private sftpWriteFile(_sftp: SFTPWrapper, p: string, data: string | Buffer): Promise<void> {
    return this.sftpCall('writeFile', (client, done) => {
      client.writeFile(p, data, (err) => done(err, undefined));
    }, 60_000);
  }

  private sftpRename(_sftp: SFTPWrapper, src: string, dest: string): Promise<void> {
    return this.sftpCall('rename', (client, done) => {
      client.rename(src, dest, (err) => done(err, undefined));
    });
  }

  private sftpUnlink(_sftp: SFTPWrapper, p: string): Promise<void> {
    return this.sftpCall('unlink', (client, done) => {
      client.unlink(p, (err) => done(err, undefined));
    });
  }

  private sftpMkdir(_sftp: SFTPWrapper, p: string): Promise<void> {
    return this.sftpCall('mkdir', (client, done) => {
      client.mkdir(p, (err) => done(err, undefined));
    });
  }

  private sftpReaddir(_sftp: SFTPWrapper, p: string): Promise<Array<{ filename: string; longname: string; attrs: SftpStats }>> {
    return this.sftpCall('readdir', (client, done) => {
      client.readdir(p, (err, list) =>
        done(err, list as Array<{ filename: string; longname: string; attrs: SftpStats }>),
      );
    });
  }

  private async ensureRemoteDir(sftp: SFTPWrapper, dirPath: string): Promise<void> {
    const normalized = normalizeRemotePath(dirPath);
    if (!normalized || normalized === '/') return;

    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      try {
        const st = await this.sftpStat(sftp, current);
        if (!st.isDirectory()) {
          throw new McpError(ErrorCode.InvalidParams, `Path component is not a directory: ${current}`);
        }
      } catch (err: any) {
        if (err instanceof McpError) throw err;
        // 不存在则创建
        try {
          await this.sftpMkdir(sftp, current);
        } catch (mkdirErr: any) {
          // 竞态：别人刚建好
          try {
            const st = await this.sftpStat(sftp, current);
            if (!st.isDirectory()) {
              throw new McpError(ErrorCode.InvalidParams, `Path component is not a directory: ${current}`);
            }
          } catch {
            throw new McpError(
              ErrorCode.InternalError,
              `Failed to create directory ${current}: ${mkdirErr?.message ?? mkdirErr}`,
            );
          }
        }
      }
    }
  }

  /** 尽量原子写入：写临时文件后 rename */
  private async atomicWrite(sftp: SFTPWrapper, absPath: string, data: string | Buffer): Promise<void> {
    const dir = pathPosix.dirname(absPath);
    const base = pathPosix.basename(absPath);
    const tmp = pathPosix.join(dir, `.${base}.ssh-mcp-tmp-${randomUUID().slice(0, 8)}`);
    try {
      await this.sftpWriteFile(sftp, tmp, data);
      try {
        await this.sftpRename(sftp, tmp, absPath);
      } catch {
        // 部分服务器 rename 不覆盖已存在文件：先删再 rename
        try {
          await this.sftpUnlink(sftp, absPath);
        } catch {
          // ignore missing
        }
        await this.sftpRename(sftp, tmp, absPath);
      }
    } catch (err) {
      try {
        await this.sftpUnlink(sftp, tmp);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  async readRemoteFile(
    path: string,
    options?: { offset?: number; limit?: number },
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const absPath = await this.resolveRemotePath(path);
      const sftp = await this.ensureSftp();

      let stats: SftpStats;
      try {
        stats = await this.sftpStat(sftp, absPath);
      } catch (err: any) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File not found: ${absPath}${err?.message ? ` (${err.message})` : ''}`,
        );
      }

      if (stats.isDirectory()) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Path is a directory, not a file: ${absPath}. Use list-dir instead.`,
        );
      }

      if (stats.size > this.maxFileReadBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File too large to read (${stats.size} bytes). Max is ${this.maxFileReadBytes} bytes. Use offset/limit with a smaller file, or exec with head/sed for huge logs.`,
        );
      }

      const buf = await this.sftpReadFile(sftp, absPath);
      // 简单二进制探测：含 NUL 则拒绝当文本读
      if (buf.includes(0)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File appears binary (contains NUL bytes): ${absPath}. Text read tools are for source/config files.`,
        );
      }

      const content = buf.toString('utf8');
      const offset = options?.offset && options.offset > 0 ? options.offset : 1;
      const limit = options?.limit && options.limit > 0 ? options.limit : DEFAULT_READ_LINE_LIMIT;
      const formatted = formatReadOutput(content, offset, limit);

      const header = `path=${absPath} lines=${formatted.startLine}-${formatted.endLine}/${formatted.totalLines}`;
      return `${header}\n${formatted.text}`;
    });
  }

  async writeRemoteFile(
    path: string,
    content: string,
    options?: { createDirs?: boolean },
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const absPath = await this.resolveRemotePath(path);
      const byteLen = Buffer.byteLength(content, 'utf8');
      if (byteLen > this.maxFileWriteBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Content too large (${byteLen} bytes). Max write size is ${this.maxFileWriteBytes} bytes.`,
        );
      }

      const sftp = await this.ensureSftp();
      let existed = false;
      try {
        const st = await this.sftpStat(sftp, absPath);
        if (st.isDirectory()) {
          throw new McpError(ErrorCode.InvalidParams, `Path is a directory: ${absPath}`);
        }
        existed = true;
      } catch (err) {
        if (err instanceof McpError) throw err;
        existed = false;
      }

      const dir = pathPosix.dirname(absPath);
      if (options?.createDirs !== false) {
        await this.ensureRemoteDir(sftp, dir);
      }

      if (existed) {
        // 已有文件就地覆盖，保留 inode/权限/owner（单文件 bind mount 友好）
        await this.sftpWriteFile(sftp, absPath, content);
      } else {
        await this.atomicWrite(sftp, absPath, content);
      }
      const action = existed ? 'updated' : 'created';
      return `${action} path=${absPath} bytes=${byteLen}${existed ? ' mode=in-place' : ''}`;
    });
  }

  async editRemoteFile(
    path: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const absPath = await this.resolveRemotePath(path);
      const sftp = await this.ensureSftp();

      let stats: SftpStats;
      try {
        stats = await this.sftpStat(sftp, absPath);
      } catch (err: any) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File not found: ${absPath}. Read the file first, or create it with write-file.`,
        );
      }
      if (stats.isDirectory()) {
        throw new McpError(ErrorCode.InvalidParams, `Path is a directory: ${absPath}`);
      }
      if (stats.size > this.maxFileReadBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File too large to edit (${stats.size} bytes). Max is ${this.maxFileReadBytes} bytes.`,
        );
      }

      const buf = await this.sftpReadFile(sftp, absPath);
      if (buf.includes(0)) {
        throw new McpError(ErrorCode.InvalidParams, `File appears binary: ${absPath}`);
      }
      const original = buf.toString('utf8');

      let result: { content: string; replacements: number };
      try {
        result = applyExactEdit(original, oldString, newString, replaceAll);
      } catch (err: any) {
        throw new McpError(ErrorCode.InvalidParams, err?.message ?? String(err));
      }

      const outBytes = Buffer.byteLength(result.content, 'utf8');
      if (outBytes > this.maxFileWriteBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Edited content too large (${outBytes} bytes). Max is ${this.maxFileWriteBytes} bytes.`,
        );
      }

      // 就地覆盖（保留 inode/权限/owner），避免单文件 bind mount 容器仍指向旧 inode
      await this.sftpWriteFile(sftp, absPath, result.content);
      return `edited path=${absPath} replacements=${result.replacements} bytes=${outBytes} mode=in-place`;
    });
  }

  async listRemoteDir(
    path: string,
    options?: { maxEntries?: number },
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const absPath = await this.resolveRemotePath(path || '.');
      const sftp = await this.ensureSftp();

      let stats: SftpStats;
      try {
        stats = await this.sftpStat(sftp, absPath);
      } catch {
        throw new McpError(ErrorCode.InvalidParams, `Directory not found: ${absPath}`);
      }
      if (!stats.isDirectory()) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Path is not a directory: ${absPath}. Use read-file for files.`,
        );
      }

      const entries = await this.sftpReaddir(sftp, absPath);
      const sorted = [...entries].sort((a, b) => a.filename.localeCompare(b.filename));
      const max = options?.maxEntries && options.maxEntries > 0
        ? options.maxEntries
        : DEFAULT_MAX_LIST_DIR_ENTRIES;
      const truncated = sorted.length > max;
      const slice = sorted.slice(0, max);

      const lines = slice.map((e) => {
        const isDir = e.attrs?.isDirectory?.() ?? false;
        const size = e.attrs?.size ?? 0;
        return isDir
          ? `${e.filename}/`
          : `${e.filename}\t${size}`;
      });

      const header = `path=${absPath} entries=${sorted.length}${truncated ? ` shown=${max}` : ''}`;
      const footer = truncated
        ? `\n(Results truncated to ${max} entries. Narrow the path or raise listing limit.)`
        : '';
      return `${header}\n${lines.join('\n')}${footer}`;
    });
  }

  // -----------------------------------------------------------------------
  // upload / download（本机 ↔ 远端；优先 rsync，否则 SFTP）
  // -----------------------------------------------------------------------

  private rsyncTarget(remotePath: string): string {
    const user = this.config.username ?? 'root';
    const host = this.config.host ?? 'localhost';
    return `${user}@${host}:${remotePath}`;
  }

  /** 从 hosts.json 取 keyPath，拼 rsync 用的 ssh 命令 */
  private async buildRsyncSshCommand(): Promise<string | null> {
    // 密码认证无法给 rsync 交互输入 → 直接回退 SFTP
    try {
      const hosts = await readHosts();
      const host = hosts.find((h) => h.id === this.hostId);
      if (host?.password && !host.keyPath) {
        return null;
      }
      const port = this.config.port ?? host?.port ?? 22;
      const parts = [
        'ssh',
        '-o', 'BatchMode=yes',
        ...rsyncStrictHostKeyArgs(),
        '-p', String(port),
      ];
      if (host?.keyPath) {
        const key = expandPath(host.keyPath);
        if (key && existsSync(key)) {
          parts.push('-i', key);
        }
      }
      // 用 shell 单行：rsync -e 需要一个字符串
      return parts.map((p) => (p.includes(' ') ? shellSingleQuote(p) : p)).join(' ');
    } catch {
      return null;
    }
  }

  private async tryRsyncUpload(
    localPath: string,
    remotePath: string,
    isDir: boolean,
  ): Promise<RsyncAttemptResult> {
    if (!(await hasBinary('rsync'))) {
      return { ok: false, skipped: true, reason: 'rsync not installed on local machine' };
    }
    const sshCmd = await this.buildRsyncSshCommand();
    if (!sshCmd) {
      return {
        ok: false,
        skipped: true,
        reason: 'rsync requires key/ssh-agent authentication (password auth cannot be used non-interactively)',
      };
    }

    const dest = this.rsyncTarget(remotePath);
    const args = buildRsyncUploadArgs({
      sshCmd,
      localPath,
      remotePath,
      dest,
      isDir,
    });
    try {
      const result = await runProcess('rsync', args, 10 * 60 * 1000);
      if (result.code !== 0) {
        const detail = summarizeProcessError(result.stderr, result.stdout);
        log('warn', 'rsync upload failed, will try SFTP', {
          code: result.code,
          stderr: detail.slice(0, 300),
        });
        return {
          ok: false,
          skipped: false,
          reason: `rsync exited with code ${result.code}${detail ? `: ${detail}` : ''}`,
        };
      }
      return { ok: true };
    } catch (err: any) {
      const reason = err?.message ?? String(err);
      log('warn', 'rsync upload error, will try SFTP', { reason });
      return { ok: false, skipped: false, reason: `rsync failed: ${reason}` };
    }
  }

  private async tryRsyncDownload(
    remotePath: string,
    localPath: string,
    isDir: boolean,
  ): Promise<RsyncAttemptResult> {
    if (!(await hasBinary('rsync'))) {
      return { ok: false, skipped: true, reason: 'rsync not installed on local machine' };
    }
    const sshCmd = await this.buildRsyncSshCommand();
    if (!sshCmd) {
      return {
        ok: false,
        skipped: true,
        reason: 'rsync requires key/ssh-agent authentication (password auth cannot be used non-interactively)',
      };
    }

    const src = this.rsyncTarget(
      isDir ? (remotePath.endsWith('/') ? remotePath : remotePath + '/') : remotePath,
    );
    const args = [
      '-az',
      '--timeout=60',
      '-e', sshCmd,
      src,
      localPath,
    ];
    try {
      const result = await runProcess('rsync', args, 10 * 60 * 1000);
      if (result.code !== 0) {
        const detail = summarizeProcessError(result.stderr, result.stdout);
        log('warn', 'rsync download failed, will try SFTP', {
          code: result.code,
          stderr: detail.slice(0, 300),
        });
        return {
          ok: false,
          skipped: false,
          reason: `rsync exited with code ${result.code}${detail ? `: ${detail}` : ''}`,
        };
      }
      return { ok: true };
    } catch (err: any) {
      const reason = err?.message ?? String(err);
      log('warn', 'rsync download error, will try SFTP', { reason });
      return { ok: false, skipped: false, reason: `rsync failed: ${reason}` };
    }
  }

  private sftpFastPut(sftp: SFTPWrapper, local: string, remote: string): Promise<void> {
    void sftp;
    return this.sftpCall('fastPut', (client, done) => {
      client.fastPut(local, remote, (err) => done(err, undefined));
    }, 10 * 60 * 1000);
  }

  private sftpFastGet(sftp: SFTPWrapper, remote: string, local: string): Promise<void> {
    void sftp;
    return this.sftpCall('fastGet', (client, done) => {
      client.fastGet(remote, local, (err) => done(err, undefined));
    }, 10 * 60 * 1000);
  }

  private async sftpUploadTree(
    sftp: SFTPWrapper,
    localPath: string,
    remotePath: string,
  ): Promise<{ files: number; bytes: number }> {
    const st = await lstat(localPath);
    if (st.isSymbolicLink()) {
      throw new McpError(ErrorCode.InvalidParams, `Refusing to upload symlink: ${localPath}`);
    }
    if (st.isFile()) {
      await this.ensureRemoteDir(sftp, pathPosix.dirname(remotePath));
      await this.sftpFastPut(sftp, localPath, remotePath);
      return { files: 1, bytes: st.size };
    }
    if (!st.isDirectory()) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported local type: ${localPath}`);
    }

    await this.ensureRemoteDir(sftp, remotePath);
    let files = 0;
    let bytes = 0;
    const walk = async (localDir: string, remoteDir: string) => {
      const entries = await readdir(localDir, { withFileTypes: true });
      for (const ent of entries) {
        const lFull = pathJoin(localDir, ent.name);
        const rFull = pathPosix.join(remoteDir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          await this.ensureRemoteDir(sftp, rFull);
          await walk(lFull, rFull);
        } else if (ent.isFile()) {
          const s = await stat(lFull);
          await this.sftpFastPut(sftp, lFull, rFull);
          files += 1;
          bytes += s.size;
        }
      }
    };
    await walk(localPath, remotePath);
    return { files, bytes };
  }

  private async sftpDownloadTree(
    sftp: SFTPWrapper,
    remotePath: string,
    localPath: string,
  ): Promise<{ files: number; bytes: number }> {
    const st = await this.sftpStat(sftp, remotePath);
    if (st.isFile()) {
      await mkdir(pathDirname(localPath), { recursive: true });
      await this.sftpFastGet(sftp, remotePath, localPath);
      return { files: 1, bytes: st.size };
    }
    if (!st.isDirectory()) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported remote type: ${remotePath}`);
    }

    await mkdir(localPath, { recursive: true });
    let files = 0;
    let bytes = 0;
    const walk = async (remoteDir: string, localDir: string) => {
      const entries = await this.sftpReaddir(sftp, remoteDir);
      for (const ent of entries) {
        const rFull = pathPosix.join(remoteDir, ent.filename);
        const lFull = pathJoin(localDir, ent.filename);
        if (ent.attrs?.isDirectory?.()) {
          await mkdir(lFull, { recursive: true });
          await walk(rFull, lFull);
        } else {
          const size = ent.attrs?.size ?? 0;
          await this.sftpFastGet(sftp, rFull, lFull);
          files += 1;
          bytes += size;
        }
      }
    };
    await walk(remotePath, localPath);
    return { files, bytes };
  }

  /**
   * 远端递归体积估算（SFTP），用于 download 预检。
   * 超过 maxBytes 时抛错；不跟随 symlink 目录死循环（SFTP readdir 已是展开后的条目）。
   */
  private async measureRemoteTree(
    sftp: SFTPWrapper,
    remotePath: string,
    maxBytes: number,
  ): Promise<{ bytes: number; files: number; isDirectory: boolean }> {
    const st = await this.sftpStat(sftp, remotePath);
    if (st.isFile()) {
      if (st.size > maxBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Remote file too large. ${buildTransferTooLargeMessage(st.size, maxBytes)}`,
        );
      }
      return { bytes: st.size, files: 1, isDirectory: false };
    }
    if (!st.isDirectory()) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported remote type: ${remotePath}`);
    }
    let bytes = 0;
    let files = 0;
    const walk = async (dir: string) => {
      const entries = await this.sftpReaddir(sftp, dir);
      for (const ent of entries) {
        const full = pathPosix.join(dir, ent.filename);
        if (ent.attrs?.isDirectory?.()) {
          await walk(full);
        } else {
          const size = ent.attrs?.size ?? 0;
          bytes += size;
          files += 1;
          if (bytes > maxBytes) {
            throw new McpError(
              ErrorCode.InvalidParams,
              `Remote tree too large while scanning ${full}. ${buildTransferTooLargeMessage(bytes, maxBytes)}`,
            );
          }
        }
      }
    };
    await walk(remotePath);
    return { bytes, files, isDirectory: true };
  }

  private async safeRemoveLocal(path: string): Promise<void> {
    try {
      await rm(path, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  /**
   * 本机 → 远端。优先 rsync，失败回退 SFTP。
   */
  async uploadLocal(
    localPath: string,
    remotePath: string,
    options?: { recursive?: boolean },
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const local = assertLocalPathAllowed(localPath);
      if (!(await pathExists(local))) {
        throw new McpError(ErrorCode.InvalidParams, `Local path not found: ${local}`);
      }

      const measured = await measureLocalTree(local);
      if (measured.isDirectory && options?.recursive === false) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Local path is a directory; set recursive=true to upload: ${local}`,
        );
      }
      if (measured.bytes > this.maxTransferBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          buildTransferTooLargeMessage(measured.bytes, this.maxTransferBytes),
        );
      }

      const remote = await this.resolveRemotePath(remotePath);

      // 先试 rsync；参数里带 --rsync-path 自动创建远端父目录，不依赖 SFTP
      // 目录：rsync src/ dest/ → 把本地目录内容同步到远端目录
      const rsync = await this.tryRsyncUpload(local, remote, measured.isDirectory);
      if (rsync.ok) {
        return (
          `uploaded method=rsync local=${local} remote=${remote} ` +
          `files=${measured.files} bytes=${measured.bytes} (${formatBytes(measured.bytes)})`
        );
      }

      // SFTP 回退；失败时合并 rsync 的真实错误，避免只报SFTP subsystem错误掩盖原因
      try {
        const sftp = await this.ensureSftp();
        await this.ensureRemoteDir(sftp, measured.isDirectory ? remote : pathPosix.dirname(remote));
        const result = await this.sftpUploadTree(sftp, local, remote);
        return (
          `uploaded method=sftp local=${local} remote=${remote} ` +
          `files=${result.files} bytes=${result.bytes} (${formatBytes(result.bytes)})`
        );
      } catch (err: any) {
        const sftpReason = err instanceof Error ? err.message : String(err);
        const rsyncLabel = rsync.skipped ? 'rsync skipped' : 'rsync failed';
        throw new McpError(
          ErrorCode.InternalError,
          `upload failed: ${rsyncLabel}: ${rsync.reason}; SFTP fallback failed: ${sftpReason}. ` +
            'Next: fix the rsync error (verify remote path and permissions), or enable "Subsystem sftp" in remote sshd_config.',
        );
      }
    });
  }

  /**
   * 远端 → 本机。优先 rsync，失败回退 SFTP。
   */
  async downloadRemote(
    remotePath: string,
    localPath: string,
    options?: { recursive?: boolean },
  ): Promise<string> {
    return this.withFileOp(async () => {
      this.resetInactivityTimer();
      const local = assertLocalPathAllowed(localPath);
      const remote = await this.resolveRemotePath(remotePath);

      const sftpProbe = await this.ensureSftp();
      let remoteStat: SftpStats;
      try {
        remoteStat = await this.sftpStat(sftpProbe, remote);
      } catch {
        throw new McpError(ErrorCode.InvalidParams, `Remote path not found: ${remote}`);
      }

      const isDir = remoteStat.isDirectory();
      if (isDir && options?.recursive === false) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Remote path is a directory; set recursive=true to download: ${remote}`,
        );
      }

      // 下载前预估体积（含目录），避免先写满磁盘再报错
      const remoteMeasure = await this.measureRemoteTree(
        sftpProbe,
        remote,
        this.maxTransferBytes,
      );
      void remoteMeasure; // 预检通过即可；实际传输后仍会复测

      // 本机目标：若 local 已存在且是目录，则下载到其下同名
      let localFinal = local;
      try {
        const lst = await lstat(local);
        if (lst.isDirectory()) {
          localFinal = pathJoin(local, pathBasename(remote));
        }
      } catch {
        // 不存在：直接用 local；父目录稍后创建
        await mkdir(pathDirname(localFinal), { recursive: true });
      }
      // 若最终目标尚不存在，失败时可整路径删除
      const targetExisted = await pathExists(localFinal);
      let rsyncFailure: RsyncAttemptResult | null = null;

      try {
        const rsync = await this.tryRsyncDownload(remote, localFinal, isDir);
        if (rsync.ok) {
          const measured = await measureLocalTree(localFinal);
          if (measured.bytes > this.maxTransferBytes) {
            if (!targetExisted) await this.safeRemoveLocal(localFinal);
            throw new McpError(
              ErrorCode.InvalidParams,
              `Downloaded size exceeds limit. ${buildTransferTooLargeMessage(measured.bytes, this.maxTransferBytes)}`,
            );
          }
          return (
            `downloaded method=rsync remote=${remote} local=${localFinal} ` +
            `files=${measured.files} bytes=${measured.bytes} (${formatBytes(measured.bytes)})`
          );
        }
        rsyncFailure = rsync;

        const sftp = await this.ensureSftp();
        const result = await this.sftpDownloadTree(sftp, remote, localFinal);
        if (result.bytes > this.maxTransferBytes) {
          if (!targetExisted) await this.safeRemoveLocal(localFinal);
          throw new McpError(
            ErrorCode.InvalidParams,
            `Downloaded size exceeds limit. ${buildTransferTooLargeMessage(result.bytes, this.maxTransferBytes)}`,
          );
        }
        return (
          `downloaded method=sftp remote=${remote} local=${localFinal} ` +
          `files=${result.files} bytes=${result.bytes} (${formatBytes(result.bytes)})`
        );
      } catch (err) {
        // 传输中途失败：若目标是新创建的，尽量清掉半成品
        if (!targetExisted) {
          await this.safeRemoveLocal(localFinal);
        }
        if (err instanceof McpError || !rsyncFailure) {
          throw err;
        }
        const sftpReason = err instanceof Error ? err.message : String(err);
        const rsyncLabel = rsyncFailure.skipped ? 'rsync skipped' : 'rsync failed';
        throw new McpError(
          ErrorCode.InternalError,
          `download failed: ${rsyncLabel}: ${rsyncFailure.reason}; SFTP fallback failed: ${sftpReason}.`,
        );
      }
    });
  }
}

export async function getOrCreateSession(
  id: string,
  hostId: string,
  config: ConnectConfig,
  forceNew = false,
  idleTtlMs = DEFAULT_SESSION_TTL_MS,
): Promise<PersistentSession> {
  let session = activeSessions.get(id);
  if (session && forceNew) {
    session.dispose('replaced by new start-session');
    activeSessions.delete(id);
    session = undefined;
  }

  if (!session) {
    session = new PersistentSession(
      id,
      hostId,
      config,
      idleTtlMs,
      DEFAULT_COMMAND_TIMEOUT_MS,
      DEFAULT_MAX_OUTPUT_BYTES,
      DEFAULT_MAX_FILE_READ_BYTES,
      DEFAULT_MAX_FILE_WRITE_BYTES,
      DEFAULT_MAX_TRANSFER_BYTES,
      (disposedId) => {
        if (activeSessions.get(disposedId) === session) {
          activeSessions.delete(disposedId);
        }
      },
    );
    activeSessions.set(id, session);
  }

  await session.ensureConnected();
  return session;
}

export function disposeAllSessions(reason: string): void {
  const sessions = [...activeSessions.values()];
  for (const session of sessions) {
    try {
      session.dispose(reason);
    } catch {
      // ignore
    }
  }
  activeSessions.clear();
}

export function installProcessHandlers(): void {
  const shutdown = (signal: string) => {
    log('info', 'Shutting down', { signal, sessions: activeSessions.size });
    disposeAllSessions(`process ${signal}`);
    // stdio MCP：尽快退出，避免悬挂连接
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}
