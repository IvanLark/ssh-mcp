import { afterEach, describe, expect, it } from 'vitest';
import { readFile, rm } from 'fs/promises';
import { formatExecOutputForModel } from '../src/output.js';
import { detectInteractivePrompt } from '../src/index.js';

describe('formatExecOutputForModel', () => {
  const files: string[] = [];
  afterEach(async () => {
    for (const f of files.splice(0)) await rm(f, { force: true });
  });

  it('returns small output unchanged with exit code header', async () => {
    const text = await formatExecOutputForModel({ output: 'ok', exitCode: 0 });
    expect(text).toBe('ok');
    const failed = await formatExecOutputForModel({ output: 'bad', exitCode: 2 });
    expect(failed).toBe('[exit_code=2]\nbad');
  });

  it('spills output over the line threshold to a local log and keeps preview', async () => {
    const output = Array.from({ length: 2500 }, (_, i) => `line-${i + 1}`).join('\n');
    const result = await formatExecOutputForModel({ output, exitCode: 3 });
    const m = result.match(/Full log: (\/.+?\.log)/);
    expect(m).toBeTruthy();
    const logPath = m![1]!;
    files.push(logPath);
    expect(result).toContain('[exit_code=3]');
    expect(result).toContain('line-1');
    expect(result).toContain('line-2500');
    expect(result).not.toContain('line-1000');
    expect(result).toContain('lines omitted');
    const stored = await readFile(logPath, 'utf8');
    expect(stored).toBe(output);
  });
});

describe('detectInteractivePrompt false positives', () => {
  it('does not treat a normal sentence ending with password as prompt', () => {
    expect(detectInteractivePrompt('Login failed: wrong password\n')).toBeNull();
  });

  it('spills and clips a huge single-line output preview', async () => {
    const output = 'x'.repeat(100_000);
    const result = await formatExecOutputForModel({ output, exitCode: 0 });
    const m = result.match(/Full log: (\/.+?\.log)/);
    expect(m).toBeTruthy();
    try {
      expect(result).toContain('(line truncated)');
      expect(result.length).toBeLessThan(25_000);
      const stored = await readFile(m![1]!, 'utf8');
      expect(stored.length).toBe(100_000);
    } finally {
      await rm(m![1]!, { force: true });
    }
  });

  it('ignores yes/no wording in earlier log lines when output continued', () => {
    const log = 'Do you want to continue? [Y/n] answered yes\nBuilding image...\nStep 5/8 done\n';
    expect(detectInteractivePrompt(log)).toBeNull();
  });

  it('still detects a prompt at the very end', () => {
    expect(detectInteractivePrompt('Building...\nContinue? [Y/n] ')).toMatch(/Y\/n|confirmation/i);
  });
});
