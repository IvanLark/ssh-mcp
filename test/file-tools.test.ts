import { describe, expect, it } from 'vitest';
import {
  applyExactEdit,
  formatReadOutput,
  joinRemotePath,
  normalizeRemotePath,
  detectLineEnding,
  convertLineEndings,
} from '../src/index.js';

describe('normalizeRemotePath / joinRemotePath', () => {
  it('normalizes absolute paths and collapses . / ..', () => {
    expect(normalizeRemotePath('/a/b/../c/./d')).toBe('/a/c/d');
    expect(normalizeRemotePath('/')).toBe('/');
    expect(normalizeRemotePath('//a//b//')).toBe('/a/b');
  });

  it('joins relative paths against a base', () => {
    expect(joinRemotePath('/home/user', 'proj/src')).toBe('/home/user/proj/src');
    expect(joinRemotePath('/home/user', '../other')).toBe('/home/other');
    expect(joinRemotePath('/home/user', '/abs/path')).toBe('/abs/path');
  });
});

describe('line endings', () => {
  it('detects crlf vs lf', () => {
    expect(detectLineEnding('a\r\nb\r\n')).toBe('\r\n');
    expect(detectLineEnding('a\nb\n')).toBe('\n');
  });

  it('converts line endings', () => {
    expect(convertLineEndings('a\nb\n', '\r\n')).toBe('a\r\nb\r\n');
    expect(convertLineEndings('a\r\nb\r\n', '\n')).toBe('a\nb\n');
  });
});

describe('applyExactEdit', () => {
  it('replaces a unique occurrence', () => {
    const r = applyExactEdit('foo bar baz', 'bar', 'qux');
    expect(r.content).toBe('foo qux baz');
    expect(r.replacements).toBe(1);
  });

  it('fails when old_string is missing', () => {
    expect(() => applyExactEdit('hello', 'missing', 'x')).toThrow(/not found/i);
  });

  it('fails when old_string is not unique without replace_all', () => {
    expect(() => applyExactEdit('aa aa aa', 'aa', 'bb')).toThrow(/matches/i);
  });

  it('replaces all when replace_all is true', () => {
    const r = applyExactEdit('aa aa aa', 'aa', 'bb', true);
    expect(r.content).toBe('bb bb bb');
    expect(r.replacements).toBe(3);
  });

  it('rejects identical old and new', () => {
    expect(() => applyExactEdit('x', 'a', 'a')).toThrow(/identical/i);
  });

  it('preserves crlf when editing', () => {
    const r = applyExactEdit('line1\r\nline2\r\n', 'line2', 'LINE2');
    expect(r.content).toBe('line1\r\nLINE2\r\n');
  });
});

describe('formatReadOutput', () => {
  it('prefixes line numbers and supports offset/limit', () => {
    const content = ['alpha', 'beta', 'gamma', 'delta'].join('\n');
    const r = formatReadOutput(content, 2, 2);
    expect(r.startLine).toBe(2);
    expect(r.endLine).toBe(3);
    expect(r.totalLines).toBe(4);
    expect(r.truncated).toBe(true);
    expect(r.text).toContain('2: beta');
    expect(r.text).toContain('3: gamma');
    expect(r.text).toContain('truncated');
  });

  it('truncates very long lines', () => {
    const long = 'x'.repeat(2500);
    const r = formatReadOutput(long, 1, 10, 100);
    expect(r.text).toContain('line truncated');
    expect(r.text.length).toBeLessThan(long.length);
  });
});
