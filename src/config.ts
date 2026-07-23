import { resolve as resolvePath } from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join as pathJoin } from 'path';
import os from 'os';

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

/** 从 package.json 读版本，避免与 package.json 漂移 */
function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // build/config.js → ../package.json；src 下 tsx 同理
    const pkgPath = pathJoin(here, '..', 'package.json');
    const raw = readFileSync(pkgPath, 'utf8');
    const v = JSON.parse(raw)?.version;
    if (typeof v === 'string' && v.length > 0) return v;
  } catch {
    // ignore
  }
  return '0.0.0';
}

export const PACKAGE_VERSION = readPackageVersion();

/** 会话空闲超时：默认 2 小时。有 pending 命令时不会按空闲处置 */
export const DEFAULT_SESSION_TTL_MS = parsePositiveIntEnv(
  'SSH_MCP_SESSION_TTL_MS',
  2 * 60 * 60 * 1000,
);

/**
 * 单条命令超时：默认 2 分钟（对齐 Claude Code / OpenCode bash 工具）。
 * 长构建可传 timeout_ms 或设环境变量，上限见 MAX_COMMAND_TIMEOUT_MS。
 */
export const DEFAULT_COMMAND_TIMEOUT_MS = parsePositiveIntEnv(
  'SSH_MCP_COMMAND_TIMEOUT_MS',
  2 * 60 * 1000,
);

/** 单条命令超时上限：默认 10 分钟（与 OpenCode MAX_TIMEOUT 一致） */
export const MAX_COMMAND_TIMEOUT_MS = parsePositiveIntEnv(
  'SSH_MCP_MAX_COMMAND_TIMEOUT_MS',
  10 * 60 * 1000,
);

/** SSH 应用层 keepalive 间隔：默认 15 秒 */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = parsePositiveIntEnv(
  'SSH_MCP_KEEPALIVE_INTERVAL_MS',
  15_000,
);

/** keepalive 连续失败次数上限：默认 3 */
export const DEFAULT_KEEPALIVE_COUNT_MAX = parsePositiveIntEnv(
  'SSH_MCP_KEEPALIVE_COUNT_MAX',
  3,
);

/** 单条命令输出缓冲上限：默认 8MB */
export const DEFAULT_MAX_OUTPUT_BYTES = parsePositiveIntEnv(
  'SSH_MCP_MAX_OUTPUT_BYTES',
  8 * 1024 * 1024,
);

/** Shell 就绪探测超时：默认 5 秒 */
export const SHELL_READY_TIMEOUT_MS = parsePositiveIntEnv(
  'SSH_MCP_SHELL_READY_TIMEOUT_MS',
  5_000,
);

/**
 * 执行前主动 ping shell 的超时（默认 4 秒）。
 * 用于发现「TCP 还在但 PTY 已僵死」的僵尸 session。
 */
export const SHELL_HEALTH_PING_TIMEOUT_MS = parsePositiveIntEnv(
  'SSH_MCP_SHELL_HEALTH_PING_TIMEOUT_MS',
  4_000,
);

/**
 * 距上次健康活动超过该间隔则在 exec 前做一次 ping（默认 45 秒）。
 * 刚成功执行过的命令不重复 ping，减少延迟。
 */
export const SHELL_HEALTH_PING_INTERVAL_MS = parsePositiveIntEnv(
  'SSH_MCP_SHELL_HEALTH_PING_INTERVAL_MS',
  45_000,
);

/** 超时/stall 发 Ctrl-C 后等待 shell 回落的时间（默认 400ms） */
export const SHELL_SOFT_RECOVER_WAIT_MS = parsePositiveIntEnv(
  'SSH_MCP_SHELL_SOFT_RECOVER_WAIT_MS',
  400,
);

/** 命令执行中无新输出的停滞超时：默认 90 秒（交互式卡死会更快失败） */
export const DEFAULT_COMMAND_IDLE_STALL_MS = parsePositiveIntEnv(
  'SSH_MCP_COMMAND_IDLE_STALL_MS',
  90_000,
);

/** 文件工具：单次可读文件体积上限（默认 5MB） */
export const DEFAULT_MAX_FILE_READ_BYTES = parsePositiveIntEnv(
  'SSH_MCP_MAX_FILE_READ_BYTES',
  5 * 1024 * 1024,
);

/** 文件工具：单次可写内容上限（默认 5MB） */
export const DEFAULT_MAX_FILE_WRITE_BYTES = parsePositiveIntEnv(
  'SSH_MCP_MAX_FILE_WRITE_BYTES',
  5 * 1024 * 1024,
);

/** read-file 默认最大行数（对齐 Claude/OpenCode） */
export const DEFAULT_READ_LINE_LIMIT = 2000;
/** read-file 单行最大字符数 */
export const DEFAULT_MAX_LINE_LENGTH = 2000;
/** list-dir 最大条目数 */
export const DEFAULT_MAX_LIST_DIR_ENTRIES = 500;
/** glob / grep 默认结果条数上限 */
export const DEFAULT_SEARCH_HEAD_LIMIT = 100;

/** upload/download 单次传输体积上限（默认 100MB，含目录合计） */
export const DEFAULT_MAX_TRANSFER_BYTES = parsePositiveIntEnv(
  'SSH_MCP_MAX_TRANSFER_BYTES',
  100 * 1024 * 1024,
);

export const MAX_COMMAND_LENGTH = 15_000;
export const MAX_CONNECT_BACKOFF_MS = 5_000;

export const HOSTS_DIR = resolvePath(os.homedir(), '.ssh-mcp');
export const HOSTS_FILE = resolvePath(HOSTS_DIR, 'hosts.json');
/** 自定义主机密钥指纹库（JSON） */
export const KNOWN_HOSTS_FILE = resolvePath(HOSTS_DIR, 'known_hosts.json');
/** 给 rsync/ssh 子进程用的 OpenSSH 格式 known_hosts */
export const OPENSSH_KNOWN_HOSTS_FILE = resolvePath(HOSTS_DIR, 'ssh_known_hosts');

/**
 * 主机密钥策略：
 * - accept-new（默认）：未知主机首次信任并写入；指纹变化则拒绝
 * - strict：未知主机也拒绝（需先有记录或手动写入）
 * - off：不校验（不推荐）
 */
export type HostKeyPolicy = 'accept-new' | 'strict' | 'off';

export function getHostKeyPolicy(): HostKeyPolicy {
  const raw = (process.env.SSH_MCP_HOST_KEY_POLICY || 'accept-new').trim().toLowerCase();
  if (raw === 'strict' || raw === 'off' || raw === 'accept-new') return raw;
  return 'accept-new';
}

export function log(
  level: 'info' | 'warn' | 'error',
  message: string,
  detail?: Record<string, unknown>,
): void {
  const payload = detail ? ` ${JSON.stringify(detail)}` : '';
  console.error(`[ssh-mcp] ${level}: ${message}${payload}`);
}

export function expandPath(input: string | undefined): string | undefined {
  if (!input) return input;
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return resolvePath(os.homedir(), input.slice(2));
  if (input.startsWith('~')) return resolvePath(os.homedir(), input.slice(1));
  return resolvePath(input);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
