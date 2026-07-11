import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ConnectConfig } from 'ssh2';
import { z } from 'zod';
import { readFile, writeFile, mkdir, stat, chmod } from 'fs/promises';
import {
  DEFAULT_KEEPALIVE_COUNT_MAX,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  HOSTS_DIR,
  HOSTS_FILE,
  expandPath,
} from './config.js';
import { attachHostKeyVerifier, ensureHostKeyStore } from './known-hosts.js';

export type StoredHost = {
  id: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  keyPath?: string;
};

const HostsSchema = z.object({
  hosts: z.array(z.object({
    id: z.string(),
    host: z.string(),
    port: z.number().int().positive().default(22),
    username: z.string(),
    password: z.string().optional(),
    keyPath: z.string().optional(),
  })).default([]),
});

export async function ensureHostsFile(): Promise<void> {
  await mkdir(HOSTS_DIR, { recursive: true });
  try {
    const stats = await stat(HOSTS_FILE);
    if (!stats.isFile()) {
      throw new McpError(ErrorCode.InternalError, `${HOSTS_FILE} exists but is not a file`);
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      await writeFile(HOSTS_FILE, JSON.stringify({ hosts: [] }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await chmod(HOSTS_FILE, 0o600).catch(() => undefined);
    } else if (err?.code !== 'EISDIR') {
      throw err;
    } else {
      throw new McpError(ErrorCode.InternalError, `${HOSTS_FILE} is a directory`);
    }
  }
}

export async function readHosts(): Promise<StoredHost[]> {
  await ensureHostsFile();
  const raw = await readFile(HOSTS_FILE, 'utf8');
  const parsed = HostsSchema.safeParse(JSON.parse(raw || '{}'));
  if (!parsed.success) {
    throw new McpError(ErrorCode.InternalError, `Failed to parse hosts.json: ${parsed.error.message}`);
  }
  return parsed.data.hosts;
}

export async function writeHosts(hosts: StoredHost[]): Promise<void> {
  await ensureHostsFile();
  await writeFile(HOSTS_FILE, JSON.stringify({ hosts }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(HOSTS_FILE, 0o600).catch(() => undefined);
}

export async function getHostConfig(hostId: string): Promise<ConnectConfig> {
  await ensureHostKeyStore();
  const hosts = await readHosts();
  const host = hosts.find((h) => h.id === hostId);
  if (!host) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Host '${hostId}' not found. Call manage-host action=list or action=add first.`,
    );
  }

  const port = host.port ?? 22;
  let config: ConnectConfig = {
    host: host.host,
    port,
    username: host.username,
    keepaliveInterval: DEFAULT_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: DEFAULT_KEEPALIVE_COUNT_MAX,
    readyTimeout: 30_000,
  };

  if (host.password) {
    config.password = host.password;
  } else if (host.keyPath) {
    const expanded = expandPath(host.keyPath);
    if (!expanded) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid key path for host '${hostId}'. Set keyPath to an existing private key (e.g. ~/.ssh/id_ed25519) via manage-host action=edit.`,
      );
    }
    const keyContent = await readFile(expanded, 'utf8');
    config.privateKey = keyContent;
    if (process.env.SSH_MCP_KEY_PASSPHRASE) {
      config.passphrase = process.env.SSH_MCP_KEY_PASSPHRASE;
    }
  } else if (process.env.SSH_AUTH_SOCK) {
    config.agent = process.env.SSH_AUTH_SOCK;
    config.agentForward = process.env.SSH_MCP_AGENT_FORWARD === '1';
  }

  config = attachHostKeyVerifier(config, host.host, port);
  return config;
}
