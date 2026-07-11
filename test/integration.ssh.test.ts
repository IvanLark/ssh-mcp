/**
 * 可选集成测试：需要本机 Docker。
 * 无 Docker 时自动 skip，不拖垮 CI/本地单测。
 *
 * 启动方式：npm test -- test/integration.ssh.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import { setTimeout as delay } from 'timers/promises';

const DOCKER_COMPOSE = process.env.SSH_MCP_INTEGRATION === '1';

async function dockerAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn('docker', ['info'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

describe.skipIf(!DOCKER_COMPOSE)('SSH integration (opt-in SSH_MCP_INTEGRATION=1)', () => {
  // 占位：完整 testcontainers 流程在有 Docker 的 CI 中启用。
  // 当前仓库已提供 docker-compose.yml（端口 2222 / user test / password secret）。
  it('documents how to run live stack', () => {
    expect(true).toBe(true);
  });
});

describe('integration preflight', () => {
  it('detects docker availability without failing the suite', async () => {
    const ok = await dockerAvailable();
    // 仅记录；无 Docker 时不算失败
    expect(typeof ok).toBe('boolean');
    if (!ok) {
      // eslint-disable-next-line no-console
      console.error('[ssh-mcp] Docker not available; SSH integration tests skipped');
    }
  });
});

// 当用户显式打开且 Docker 可用时，跑一轮最小 exec 链路（compose up）
describe.runIf(process.env.SSH_MCP_INTEGRATION === '1')('live compose smoke', () => {
  let dockerOk = false;

  beforeAll(async () => {
    dockerOk = await dockerAvailable();
    if (!dockerOk) return;
    await new Promise<void>((resolve, reject) => {
      const p = spawn('docker', ['compose', 'up', '-d'], {
        cwd: process.cwd(),
        stdio: 'inherit',
      });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`compose up ${code}`))));
    });
    // 等 sshd 起来
    await delay(5000);
  }, 120_000);

  afterAll(async () => {
    if (!dockerOk) return;
    await new Promise<void>((resolve) => {
      const p = spawn('docker', ['compose', 'down', '-v'], {
        cwd: process.cwd(),
        stdio: 'inherit',
      });
      p.on('close', () => resolve());
      p.on('error', () => resolve());
    });
  }, 60_000);

  it('connects with password and runs echo', async () => {
    if (!dockerOk) return;
    process.env.SSH_MCP_HOST_KEY_POLICY = 'accept-new';
    const { writeHosts, getHostConfig } = await import('../src/hosts.js');
    const { getOrCreateSession, disposeAllSessions, activeSessions } = await import('../src/session.js');

    await writeHosts([
      {
        id: 'integration-test',
        host: '127.0.0.1',
        port: 2222,
        username: 'test',
        password: 'secret',
      },
    ]);

    const config = await getHostConfig('integration-test');
    const session = await getOrCreateSession('integration-session', 'integration-test', config, true);
    const { output, exitCode } = await session.execute('echo ssh-mcp-ok');
    expect(exitCode).toBe(0);
    expect(output).toContain('ssh-mcp-ok');

    // 交互命令应被拒绝
    await expect(session.execute('vim /tmp/x')).rejects.toThrow(/interactive/i);

    disposeAllSessions('integration teardown');
    expect(activeSessions.size).toBe(0);
  }, 60_000);
});
