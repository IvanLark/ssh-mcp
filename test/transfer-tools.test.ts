import { describe, expect, it } from 'vitest';
import { homedir } from 'os';
import { join } from 'path';
import {
  assertLocalPathAllowed,
  formatBytes,
  measureLocalTree,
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
