/**
 * 本地伪 SSH 服务端集成测试（不依赖 Docker / 外网）。
 * 用 ssh2.Server + 本机 bash 模拟远端交互 shell，验证：
 * - 大输出落本地 .log 且不再断开 session
 * - 后台任务启动/status/logs/wait/kill 及 session 重建后仍可查询
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Server } from 'ssh2';
import { generateKeyPairSync } from 'crypto';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import { mkdtemp, rm, stat } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PersistentSession } from '../src/session.js';
import {
  cleanOldJobs,
  getJobLogs,
  getJobStatus,
  killJob,
  launchBackgroundJob,
  readJobMeta,
  saveJobMeta,
  waitJob,
  type JobMeta,
} from '../src/jobs.js';
import { JOBS_DIR } from '../src/config.js';
import { formatExecOutputForModel } from '../src/output.js';

type FakeServer = {
  port: number;
  close: () => Promise<void>;
};

const hasPython3 = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

/** 用 Python pty 桥接把管道 stdin/stdout 接到真实交互式 bash，复现终端输入队列行为 */
const PTY_BRIDGE_SCRIPT = `
import os, pty, sys, select, signal
home = sys.argv[1]
pid, fd = pty.fork()
if pid == 0:
    os.environ['HOME'] = home
    os.environ['TERM'] = 'xterm-256color'
    os.environ['PS1'] = ''
    os.environ['PS2'] = ''
    os.execv('/bin/bash', ['bash', '--norc', '--noprofile', '-i'])
while True:
    r, _, _ = select.select([0, fd], [], [])
    if 0 in r:
        try:
            data = os.read(0, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(fd, data)
    if fd in r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)
try:
    os.kill(pid, signal.SIGKILL)
except OSError:
    pass
try:
    os.waitpid(pid, 0)
except OSError:
    pass
`;

async function startFakeSshServer(
  remoteHome: string,
  options?: { pty?: boolean },
): Promise<FakeServer> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const sessions: ChildProcessWithoutNullStreams[] = [];

  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'test' && ctx.password === 'secret') {
        ctx.accept();
      } else {
        ctx.reject(['password']);
      }
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acceptPty) => acceptPty?.());
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          const proc = options?.pty
            ? spawn('python3', ['-u', '-c', PTY_BRIDGE_SCRIPT, remoteHome], {
                env: { ...process.env, HOME: remoteHome, TERM: 'xterm-256color' },
                stdio: ['pipe', 'pipe', 'pipe'],
              })
            : spawn('bash', ['--norc', '--noprofile'], {
                env: {
                  ...process.env,
                  HOME: remoteHome,
                  PS1: '',
                  TERM: 'dumb',
                },
                stdio: ['pipe', 'pipe', 'pipe'],
              });
          sessions.push(proc);
          stream.on('data', (d: Buffer) => proc.stdin.write(d));
          proc.stdout.on('data', (d) => stream.write(d));
          proc.stderr.on('data', (d) => stream.write(d));
          stream.on('close', () => proc.kill('SIGKILL'));
          proc.on('close', () => {
            try {
              stream.exit(0);
              stream.end();
            } catch {
              // ignore
            }
          });
        });
      });
    });
    client.on('error', () => undefined);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    close: async () => {
      for (const p of sessions) p.kill('SIGKILL');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('local fake ssh session', () => {
  let remoteHome = '';
  let fake: FakeServer;
  const cleanupFiles: string[] = [];
  const createdAt = Date.now();

  beforeAll(async () => {
    process.env.SSH_MCP_HOST_KEY_POLICY = 'off';
    remoteHome = await mkdtemp(join(tmpdir(), 'ssh-mcp-fake-home-'));
    fake = await startFakeSshServer(remoteHome);
  }, 30_000);

  afterEach(async () => {
    for (const f of cleanupFiles.splice(0)) {
      await rm(f, { force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await fake.close();
    await rm(remoteHome, { recursive: true, force: true });
  });

  function makeSession(id: string): PersistentSession {
    return new PersistentSession(id, 'fake-host', {
      host: '127.0.0.1',
      port: fake.port,
      username: 'test',
      password: 'secret',
    });
  }

  it('spills large output to local log and keeps session usable', async () => {
    const session = makeSession(`local-big-${createdAt}`);
    try {
      const res = await session.execute('seq 1 100000');
      expect(res.exitCode).toBe(0);
      expect(res.spilled).toBe(true);
      expect(res.output).toBe('');
      expect(res.outputFile).toBeTruthy();
      cleanupFiles.push(res.outputFile!);
      const st = await stat(res.outputFile!);
      expect(st.size).toBeGreaterThan(500_000);
      const stored = readFileSync(res.outputFile!, 'utf8');
      expect(stored.startsWith('1\n2\n')).toBe(true);
      expect(stored.trimEnd().endsWith('100000')).toBe(true);
      expect(res.outputLines).toBe(100000);
      const preview = await formatExecOutputForModel({
        output: res.output,
        exitCode: res.exitCode,
        outputFile: res.outputFile,
        outputBytes: res.outputBytes,
        outputLines: res.outputLines,
      });
      expect(preview).toContain('Full log:');
      expect(preview).toContain('\n1\n2\n');
      expect(preview).toContain('100000');
      expect(preview).toContain('lines omitted');
      expect(session.getInfo().state).toBe('connected');
      expect(session.getInfo().lastCommandOutcome).toBe('completed (exit=0)');

      // 大输出之后同一条 session 仍可继续执行
      const next = await session.execute('echo still-alive');
      expect(next.exitCode).toBe(0);
      expect(next.output).toContain('still-alive');
    } finally {
      session.dispose('test cleanup');
    }
  }, 30_000);

  it.skipIf(!hasPython3)(
    'completes multi-line script and marker when command flushes tty input queue (pty)',
    async () => {
      const ptyHome = await mkdtemp(join(tmpdir(), 'ssh-mcp-fake-pty-home-'));
      const ptyFake = await startFakeSshServer(ptyHome, { pty: true });
      const session = new PersistentSession(`local-pty-${createdAt}`, 'fake-host', {
        host: '127.0.0.1',
        port: ptyFake.port,
        username: 'test',
        password: 'secret',
      });
      try {
        // 模拟 apt/dpkg/sudo 等命令清空终端输入队列；旧实现会吞掉后续行和 marker
        const command = [
          'set -e',
          'echo BE""FORE',
          `python3 -c "import termios; termios.tcflush(0, termios.TCIFLUSH); print('FLU''SHED')" 2>&1 | tail -15`,
          'echo AFT""ER',
          'echo LA""ST',
        ].join('\n');
        const res = await session.execute(command, { timeoutMs: 8_000 });
        expect(res.exitCode).toBe(0);
        expect(res.output).toContain('BEFORE');
        expect(res.output).toContain('FLUSHED');
        expect(res.output).toContain('AFTER');
        expect(res.output).toContain('LAST');

        // 完成后同一 session 仍可继续执行
        const next = await session.execute('echo mcp-ok', { timeoutMs: 5_000 });
        expect(next.exitCode).toBe(0);
        expect(next.output).toContain('mcp-ok');
      } finally {
        session.dispose('test cleanup');
        await ptyFake.close();
        await rm(ptyHome, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it('runs background job detached, survives session dispose, reports logs and exit code', async () => {
    const first = makeSession(`local-job-a-${createdAt}`);
    let meta: JobMeta | null = null;
    try {
      meta = await launchBackgroundJob({
        session: first,
        hostId: `fake-host-${createdAt}`,
        sessionId: 'first',
        command: 'echo bg-start; sleep 1; echo bg-end; exit 7',
      });
      cleanupFiles.push(join(JOBS_DIR, `${meta.jobId}.json`));
      const logFile = join(remoteHome, '.ssh-mcp-jobs', meta.jobId, 'output.log');
      expect(existsSync(logFile)).toBe(true);
      expect((await stat(join(remoteHome, '.ssh-mcp-jobs'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(remoteHome, '.ssh-mcp-jobs', meta.jobId))).mode & 0o777).toBe(0o700);
      expect((await stat(logFile)).mode & 0o777).toBe(0o600);
      expect(await readJobMeta(meta.jobId)).toMatchObject({ jobId: meta.jobId });

      const running = await getJobStatus(first, meta);
      expect(['running', 'exited']).toContain(running.state);

      // 模拟 MCP 重启/旧 session 销毁：用新 session 查询已保存的 job
      first.dispose('simulate restart');
      const second = makeSession(`local-job-b-${createdAt}`);
      try {
        const { status, timedOut } = await waitJob(second, meta, 10_000);
        expect(timedOut).toBe(false);
        expect(status.state).toBe('exited');
        expect(status.exitCode).toBe(7);
        const logs = await getJobLogs(second, meta, 20);
        expect(logs.output).toContain('bg-start');
        expect(logs.output).toContain('bg-end');
      } finally {
        second.dispose('test cleanup');
      }
    } finally {
      first.dispose('test cleanup');
    }
  }, 30_000);

  it('kills a running background job', async () => {
    const session = makeSession(`local-kill-${createdAt}`);
    let meta: JobMeta | null = null;
    try {
      meta = await launchBackgroundJob({
        session,
        hostId: `fake-host-${createdAt}`,
        sessionId: 'kill',
        command: 'sleep 30',
      });
      cleanupFiles.push(join(JOBS_DIR, `${meta.jobId}.json`));
      await new Promise((r) => setTimeout(r, 300));
      const before = await getJobStatus(session, meta);
      expect(before.state).toBe('running');

      await killJob(session, meta);
      const { status, timedOut } = await waitJob(session, meta, 5000);
      expect(timedOut).toBe(false);
      expect(status.state).not.toBe('running');
    } finally {
      session.dispose('test cleanup');
    }
  }, 30_000);

  it('uses persisted remote metadata file path after save/load', async () => {
    const meta: JobMeta = {
      jobId: `job-meta-${createdAt}`,
      hostId: 'fake',
      sessionId: 's',
      command: 'echo hi',
      remoteDir: '~/.ssh-mcp-jobs/x',
      logPath: '~/.ssh-mcp-jobs/x/output.log',
      remotePidFile: '~/.ssh-mcp-jobs/x/pid',
      remoteExitFile: '~/.ssh-mcp-jobs/x/exit_code',
      createdAt,
    };
    await saveJobMeta(meta);
    cleanupFiles.push(join(JOBS_DIR, `${meta.jobId}.json`));
    expect(await readJobMeta(meta.jobId)).toEqual(meta);
    // 确保测试确实写在临时清理列表对应的本地元数据文件里
    expect(readFileSync(join(JOBS_DIR, `${meta.jobId}.json`), 'utf8')).toContain(meta.jobId);
  });
  it('cleans old job metadata and remote job dirs', async () => {
    const session = makeSession(`local-clean-${createdAt}`);
    try {
      const oldId = `job-old-${createdAt}`;
      const meta: JobMeta = {
        jobId: oldId,
        hostId: `fake-host-${createdAt}`,
        sessionId: 'clean',
        command: 'echo old',
        remoteDir: `~/.ssh-mcp-jobs/${oldId}`,
        logPath: `~/.ssh-mcp-jobs/${oldId}/output.log`,
        remotePidFile: `~/.ssh-mcp-jobs/${oldId}/pid`,
        remoteExitFile: `~/.ssh-mcp-jobs/${oldId}/exit_code`,
        createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
      };
      await saveJobMeta(meta);
      await session.execute(`mkdir -p "$HOME/.ssh-mcp-jobs/${oldId}" && echo old > "$HOME/.ssh-mcp-jobs/${oldId}/output.log"`);
      const result = await cleanOldJobs(async () => session, 7);
      expect(result.cleaned).toContain(oldId);
      expect(existsSync(join(JOBS_DIR, `${oldId}.json`))).toBe(false);
      expect(existsSync(join(remoteHome, '.ssh-mcp-jobs', oldId))).toBe(false);
    } finally {
      session.dispose('test cleanup');
    }
  }, 30_000);

});
