import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { resolve as resolvePath, join as pathJoin } from 'path';
import { readdir, lstat, stat } from 'fs/promises';
import os from 'os';
import { expandPath } from './config.js';

const BLOCKED_LOCAL_PREFIXES = [
  '/etc',
  '/System',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/dev',
  '/proc',
  '/sys',
  '/var/root',
  '/private/etc',
  '/private/var/root',
];

/** 本机路径默认允许前缀：home、cwd、/tmp；可用环境变量追加 */
export function defaultLocalAllowPrefixes(): string[] {
  const extras = (process.env.SSH_MCP_LOCAL_ALLOW_PREFIXES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => expandPath(s)!)
    .filter(Boolean);
  return [
    os.homedir(),
    process.cwd(),
    resolvePath('/tmp'),
    resolvePath(os.tmpdir()),
    ...extras,
  ];
}

/**
 * 校验本机路径是否允许被 upload/download 使用。
 */
export function assertLocalPathAllowed(
  localPath: string,
  allowPrefixes: string[] = defaultLocalAllowPrefixes(),
): string {
  const expanded = expandPath(localPath);
  if (!expanded) {
    throw new McpError(ErrorCode.InvalidParams, 'local_path is required');
  }
  const resolved = resolvePath(expanded);
  if (resolved === '/' || resolved === '') {
    throw new McpError(ErrorCode.InvalidParams, 'Refusing to use filesystem root as local_path');
  }

  const blocked = BLOCKED_LOCAL_PREFIXES.some(
    (p) => resolved === p || resolved.startsWith(p + '/'),
  );
  if (blocked) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Local path not allowed (system path): ${resolved}`,
    );
  }

  const allowed = allowPrefixes
    .map((p) => resolvePath(p))
    .some((prefix) => resolved === prefix || resolved.startsWith(prefix + '/'));
  if (!allowed) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Local path not under allowed prefixes: ${resolved}. ` +
        `Allowed roots: ${allowPrefixes.join(', ')}. ` +
        'Set SSH_MCP_LOCAL_ALLOW_PREFIXES to add more.',
    );
  }
  return resolved;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** 递归统计目录/文件总字节数与文件数 */
export async function measureLocalTree(
  localPath: string,
): Promise<{ bytes: number; files: number; isDirectory: boolean }> {
  const st = await lstat(localPath);
  if (st.isSymbolicLink()) {
    return { bytes: st.size, files: 1, isDirectory: false };
  }
  if (!st.isDirectory()) {
    return { bytes: st.size, files: 1, isDirectory: false };
  }
  let bytes = 0;
  let files = 0;
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = pathJoin(dir, ent.name);
      if (ent.isSymbolicLink()) {
        files += 1;
        continue;
      }
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        const s = await stat(full);
        bytes += s.size;
        files += 1;
      }
    }
  };
  await walk(localPath);
  return { bytes, files, isDirectory: true };
}
