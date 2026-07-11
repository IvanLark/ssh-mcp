import { describe, expect, it } from 'vitest';
import {
  basenameGlobPattern,
  buildRemoteGlobCommand,
  buildRemoteGrepCommand,
  formatGlobResult,
  formatGrepResult,
  shellSingleQuote,
} from '../src/index.js';

describe('shellSingleQuote', () => {
  it('wraps and escapes single quotes', () => {
    expect(shellSingleQuote('abc')).toBe("'abc'");
    expect(shellSingleQuote("a'b")).toBe("'a'\"'\"'b'");
  });
});

describe('basenameGlobPattern', () => {
  it('takes the last path segment', () => {
    expect(basenameGlobPattern('**/*.ts')).toBe('*.ts');
    expect(basenameGlobPattern('src/**/*.js')).toBe('*.js');
    expect(basenameGlobPattern('*.json')).toBe('*.json');
  });
});

describe('buildRemoteGlobCommand', () => {
  it('embeds quoted root and pattern and uses rg/find fallback', () => {
    const cmd = buildRemoteGlobCommand('/tmp/proj', '**/*.ts', 50);
    expect(cmd).toContain("rg --files");
    expect(cmd).toContain("'/tmp/proj'");
    expect(cmd).toContain("'**/*.ts'");
    expect(cmd).toContain('find ');
    expect(cmd).toContain('head -n 50');
  });
});

describe('buildRemoteGrepCommand', () => {
  it('embeds pattern and optional flags', () => {
    const cmd = buildRemoteGrepCommand({
      pattern: 'foo.*bar',
      root: '/tmp/proj',
      include: '*.ts',
      caseInsensitive: true,
      headLimit: 20,
    });
    expect(cmd).toContain('rg -n -i');
    expect(cmd).toContain("'/tmp/proj'");
    expect(cmd).toContain("'foo.*bar'");
    expect(cmd).toContain("'*.ts'");
    expect(cmd).toContain('grep -RIn');
    expect(cmd).toContain('head -n 20');
  });
});

describe('formatGlobResult / formatGrepResult', () => {
  it('formats empty and truncated glob results', () => {
    expect(formatGlobResult([], 10)).toBe('No files found');
    const text = formatGlobResult(['/a', '/b'], 2);
    expect(text).toContain('/a');
    expect(text).toContain('truncated');
  });

  it('formats grep matches with header', () => {
    expect(formatGrepResult([], 'x', 10)).toBe('No matches found');
    const text = formatGrepResult(['a.ts:1: hi'], 'hi', 10);
    expect(text).toContain('Found 1 matches');
    expect(text).toContain('a.ts:1: hi');
  });
});
