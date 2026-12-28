import { afterEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'os';
import { join } from 'path';
import {
  assertLocalPathAllowed,
  buildRsyncUploadArgs,
  buildTransferTooLargeMessage,
  formatBytes,
  measureLocalTree,
  PersistentSession,
} from '../src/index.js';
import { mkdtemp, writeFile, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';

describe('assertLocalPathAllowed', () => {
  it('allows paths under home', () => {
    const p = join(homedir(), 'projects', 'demo.txt');
    expect(assertLocalPathAllowed(p)).toContain(homedir());
  });

  it('allows /tmp', () => {
    const p = '/tmp/ssh-mcp-upload-test.txt';
    expect(assertLocalPathAllowed(p)).toBe('/tmp/ssh-mcp-upload-test.txt');
  });

  it('rejects system paths', () => {
    expect(() => assertLocalPathAllowed('/etc/passwd')).toThrow(/not allowed|system/i);
  });

  it('rejects filesystem root', () => {
    expect(() => assertLocalPathAllowed('/')).toThrow(/root/i);
  });

  it('rejects paths outside allow prefixes', () => {
    // 用一个通常不在 allow 列表里的路径（若碰巧在 home 下会 skip）
    const weird = '/var/log/system.log';
    expect(() => assertLocalPathAllowed(weird)).toThrow(/not under allowed|not allowed/i);
  });
});

describe('formatBytes', () => {
  it('formats units', () => {
    expect(formatBytes(500)).toBe('500B');
    expect(formatBytes(2048)).toContain('KB');
    expect(formatBytes(2 * 1024 * 1024)).toContain('MB');
  });
});

describe('measureLocalTree', () => {
  it('measures a small file tree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-measure-'));
    try {
      await writeFile(join(dir, 'a.txt'), 'hello');
      await mkdir(join(dir, 'sub'));
      await writeFile(join(dir, 'sub', 'b.txt'), 'world!');
      const m = await measureLocalTree(dir);
      expect(m.isDirectory).toBe(true);
      expect(m.files).toBe(2);
      expect(m.bytes).toBe('hello'.length + 'world!'.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('buildRsyncUploadArgs', () => {
  const base = {
    sshCmd: 'ssh -o BatchMode=yes -p 22',
    localPath: '/tmp/src.bin',
    remotePath: '/opt/app/nested/src.bin',
    dest: 'root@example.com:/opt/app/nested/src.bin',
    isDir: false,
  };

  it('creates the remote parent directory before running rsync', () => {
    const args = buildRsyncUploadArgs(base);
    const idx = args.indexOf('--rsync-path');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("mkdir -p -- '/opt/app/nested' && rsync");
    expect(args).toContain('/tmp/src.bin');
    expect(args).toContain('root@example.com:/opt/app/nested/src.bin');
  });

  it('escapes single quotes in parent directory', () => {
    const args = buildRsyncUploadArgs({
      ...base,
      remotePath: "/srv/it's dir/src.bin",
      dest: "root@example.com:/srv/it's dir/src.bin",
    });
    const idx = args.indexOf('--rsync-path');
    expect(args[idx + 1]).toBe("mkdir -p -- '/srv/it'\"'\"'s dir' && rsync");
  });

  it('appends trailing slash for directory sources and skips mkdir at root parent', () => {
    const dirArgs = buildRsyncUploadArgs({
      ...base,
      localPath: '/tmp/dir',
      remotePath: '/opt/app/dir',
      dest: 'root@example.com:/opt/app/dir',
      isDir: true,
    });
    expect(dirArgs).toContain('/tmp/dir/');

    const rootArgs = buildRsyncUploadArgs({
      ...base,
      remotePath: '/src.bin',
      dest: 'root@example.com:/src.bin',
    });
    expect(rootArgs).not.toContain('--rsync-path');
  });
});

describe('buildTransferTooLargeMessage', () => {
  it('includes current limit, how to raise it, and split hint', () => {
    const msg = buildTransferTooLargeMessage(200 * 1024 * 1024, 100 * 1024 * 1024);
    expect(msg).toContain('200.00MB');
    expect(msg).toContain('100.00MB');
    expect(msg).toContain(`SSH_MCP_MAX_TRANSFER_BYTES=${100 * 1024 * 1024}`);
    expect(msg).toMatch(/Raise SSH_MCP_MAX_TRANSFER_BYTES/);
    expect(msg).toMatch(/split the transfer/);
  });
});

describe('uploadLocal transfer fallback and errors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const config = { host: '127.0.0.1', port: 22, username: 'test' };

  async function withLocalFile(fn: (file: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-upload-'));
    try {
      const file = join(dir, 'demo.txt');
      await writeFile(file, '0123456789');
      await fn(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('does not touch SFTP when rsync upload succeeds', async () => {
    await withLocalFile(async (file) => {
      const session = new PersistentSession('upload-ok', 'fake', config);
      try {
        const rsyncSpy = vi
          .spyOn(session as any, 'tryRsyncUpload')
          .mockResolvedValue({ ok: true });
        const sftpSpy = vi
          .spyOn(session as any, 'ensureSftp')
          .mockRejectedValue(new Error('SFTP should not be called'));
        const result = await session.uploadLocal(file, '/opt/app/nested/a.txt');
        expect(result).toContain('method=rsync');
        expect(result).toContain('remote=/opt/app/nested/a.txt');
        expect(sftpSpy).not.toHaveBeenCalled();
        expect(rsyncSpy.mock.calls[0]?.[1]).toBe('/opt/app/nested/a.txt');
        expect(rsyncSpy.mock.calls[0]?.[2]).toBe(false);
      } finally {
        session.dispose('test cleanup');
      }
    });
  });

  it('merges real rsync error with SFTP fallback failure', async () => {
    await withLocalFile(async (file) => {
      const session = new PersistentSession('upload-fail', 'fake', config);
      try {
        vi.spyOn(session as any, 'tryRsyncUpload').mockResolvedValue({
          ok: false,
          skipped: false,
          reason: 'rsync exited with code 23: mkdir failed: Permission denied',
        });
        vi.spyOn(session as any, 'ensureSftp').mockRejectedValue(
          new Error('SFTP unavailable: Unable to start subsystem: sftp'),
        );
        const err = await session.uploadLocal(file, '/opt/app/a.txt').catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('upload failed: rsync failed: rsync exited with code 23');
        expect(err.message).toContain('Unable to start subsystem: sftp');
        expect(err.message).toMatch(/Subsystem sftp/);
      } finally {
        session.dispose('test cleanup');
      }
    });
  });

  it('reports env var and split hint when file exceeds transfer limit', async () => {
    await withLocalFile(async (file) => {
      // 参数 9 为 maxTransferBytes；设成 4 字节触发超限
      const session = new PersistentSession(
        'upload-limit',
        'fake',
        config,
        0,
        0,
        0,
        0,
        0,
        4,
      );
      try {
        const err = await session.uploadLocal(file, '/tmp/remote.txt').catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('SSH_MCP_MAX_TRANSFER_BYTES=4');
        expect(err.message).toMatch(/Raise SSH_MCP_MAX_TRANSFER_BYTES/);
        expect(err.message).toMatch(/split the transfer/);
      } finally {
        session.dispose('test cleanup');
      }
    });
  });

  it('expands ~ via shell $HOME when SFTP is unavailable', async () => {
    const session = new PersistentSession('resolve-tilde', 'fake', config);
    try {
      vi.spyOn(session as any, 'ensureSftp').mockRejectedValue(
        new Error('SFTP unavailable: Unable to start subsystem: sftp'),
      );
      const execSpy = vi
        .spyOn(session, 'execute')
        .mockResolvedValue({ output: '/home/alice\n', exitCode: 0 });
      const resolved = await (session as any).resolveRemotePath('~/projects/demo.txt');
      expect(resolved).toBe('/home/alice/projects/demo.txt');
      expect(execSpy).toHaveBeenCalled();
    } finally {
      session.dispose('test cleanup');
    }
  });
});
