import { createHash } from 'crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  appendFileSync,
} from 'fs';
import { mkdir, writeFile, chmod } from 'fs/promises';
import type { ConnectConfig } from 'ssh2';
import {
  HOSTS_DIR,
  KNOWN_HOSTS_FILE,
  OPENSSH_KNOWN_HOSTS_FILE,
  getHostKeyPolicy,
  log,
} from './config.js';

type KnownHostEntry = {
  host: string;
  port: number;
  /** base64 编码的原始 host key */
  keyBase64: string;
  /** sha256 指纹，便于人工核对 */
  fingerprintSha256: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

type KnownHostsFile = {
  hosts: KnownHostEntry[];
};

function hostId(host: string, port: number): string {
  return `${host}:${port}`;
}

function fingerprintSha256(key: Buffer): string {
  return createHash('sha256').update(key).digest('base64');
}

function ensureKnownHostsSync(): void {
  mkdirSync(HOSTS_DIR, { recursive: true });
  if (!existsSync(KNOWN_HOSTS_FILE)) {
    writeFileSync(KNOWN_HOSTS_FILE, JSON.stringify({ hosts: [] }, null, 2), { mode: 0o600 });
  }
  if (!existsSync(OPENSSH_KNOWN_HOSTS_FILE)) {
    writeFileSync(OPENSSH_KNOWN_HOSTS_FILE, '', { mode: 0o600 });
  }
}

function readKnownHostsSync(): KnownHostEntry[] {
  ensureKnownHostsSync();
  try {
    const raw = readFileSync(KNOWN_HOSTS_FILE, 'utf8');
    const parsed = JSON.parse(raw || '{}') as KnownHostsFile;
    return Array.isArray(parsed.hosts) ? parsed.hosts : [];
  } catch {
    return [];
  }
}

function writeKnownHostsSync(hosts: KnownHostEntry[]): void {
  ensureKnownHostsSync();
  writeFileSync(KNOWN_HOSTS_FILE, JSON.stringify({ hosts }, null, 2), { mode: 0o600 });
}

function appendOpensshComment(host: string, port: number, key: Buffer): void {
  ensureKnownHostsSync();
  const fp = fingerprintSha256(key);
  const line = `# ssh-mcp ${host}:${port} sha256:${fp}\n`;
  try {
    const existing = readFileSync(OPENSSH_KNOWN_HOSTS_FILE, 'utf8');
    if (existing.includes(`sha256:${fp}`)) return;
    appendFileSync(OPENSSH_KNOWN_HOSTS_FILE, line);
  } catch {
    writeFileSync(OPENSSH_KNOWN_HOSTS_FILE, line, { mode: 0o600 });
  }
}

/**
 * 为 ConnectConfig 挂上 hostVerifier。
 * 策略见 SSH_MCP_HOST_KEY_POLICY：accept-new | strict | off。
 */
export function attachHostKeyVerifier(
  config: ConnectConfig,
  host: string,
  port: number,
): ConnectConfig {
  const policy = getHostKeyPolicy();
  if (policy === 'off') {
    log('warn', 'Host key verification disabled (SSH_MCP_HOST_KEY_POLICY=off)');
    return config;
  }

  // ssh2：无 hostHash 时 callback 收到原始 key Buffer
  const verifier = (key: Buffer, verify?: (ok: boolean) => void): boolean | void => {
    const decide = (ok: boolean): boolean => {
      if (typeof verify === 'function') {
        verify(ok);
      }
      return ok;
    };

    try {
      const list = readKnownHostsSync();
      const fp = fingerprintSha256(key);
      const keyB64 = key.toString('base64');
      const id = hostId(host, port);
      const found = list.find((h) => hostId(h.host, h.port) === id);

      if (found) {
        if (found.keyBase64 === keyB64 || found.fingerprintSha256 === fp) {
          found.lastSeenAt = new Date().toISOString();
          writeKnownHostsSync(list);
          return decide(true);
        }
        log('error', 'HOST KEY MISMATCH — possible MITM', {
          host,
          port,
          expected: found.fingerprintSha256,
          actual: fp,
        });
        return decide(false);
      }

      if (policy === 'strict') {
        log('error', 'Unknown host key rejected (strict policy)', {
          host,
          port,
          fingerprint: fp,
        });
        return decide(false);
      }

      // accept-new：首次信任并落盘
      const now = new Date().toISOString();
      list.push({
        host,
        port,
        keyBase64: keyB64,
        fingerprintSha256: fp,
        firstSeenAt: now,
        lastSeenAt: now,
      });
      writeKnownHostsSync(list);
      appendOpensshComment(host, port, key);
      log('info', 'Trusted new host key (accept-new)', { host, port, fingerprint: fp });
      return decide(true);
    } catch (err: any) {
      log('error', 'Host key verification error', { reason: err?.message ?? String(err) });
      return decide(false);
    }
  };

  return {
    ...config,
    hostVerifier: verifier as ConnectConfig['hostVerifier'],
  };
}

/** rsync 用的 OpenSSH 主机密钥检查参数（与进程内策略对齐） */
export function rsyncStrictHostKeyArgs(): string[] {
  const policy = getHostKeyPolicy();
  if (policy === 'off') {
    return ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null'];
  }
  const checking = policy === 'strict' ? 'yes' : 'accept-new';
  return [
    '-o',
    `StrictHostKeyChecking=${checking}`,
    '-o',
    `UserKnownHostsFile=${OPENSSH_KNOWN_HOSTS_FILE}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
  ];
}

export async function ensureHostKeyStore(): Promise<void> {
  await mkdir(HOSTS_DIR, { recursive: true });
  if (!existsSync(KNOWN_HOSTS_FILE)) {
    await writeFile(KNOWN_HOSTS_FILE, JSON.stringify({ hosts: [] }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(KNOWN_HOSTS_FILE, 0o600).catch(() => undefined);
  }
  if (!existsSync(OPENSSH_KNOWN_HOSTS_FILE)) {
    await writeFile(OPENSSH_KNOWN_HOSTS_FILE, '', { encoding: 'utf8', mode: 0o600 });
    await chmod(OPENSSH_KNOWN_HOSTS_FILE, 0o600).catch(() => undefined);
  }
}
