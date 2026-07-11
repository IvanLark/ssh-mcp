import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizeCommand,
  formatCommandResult,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
} from '../src/index.js';

describe('sanitizeCommand', () => {
  it('trims and accepts normal commands', () => {
    expect(sanitizeCommand('  ls -la  ')).toBe('ls -la');
  });

  it('rejects empty commands', () => {
    expect(() => sanitizeCommand('   ')).toThrow(/empty/i);
  });

  it('rejects oversized commands with accurate max length in message', () => {
    const long = 'x'.repeat(15_001);
    expect(() => sanitizeCommand(long)).toThrow(/max 15000/i);
  });
});

describe('formatCommandResult', () => {
  it('returns plain output for exit code 0', () => {
    expect(formatCommandResult('/home/user', 0)).toBe('/home/user');
  });

  it('prefixes non-zero exit codes without dropping output', () => {
    expect(formatCommandResult('not found', 2)).toBe('[exit_code=2]\nnot found');
  });
});

describe('runtime defaults', () => {
  it('exposes positive timeout and buffer defaults aligned with Claude/OpenCode', () => {
    expect(DEFAULT_SESSION_TTL_MS).toBeGreaterThan(0);
    // 默认 2 分钟（与 Claude Bash / OpenCode shell 一致），上限 10 分钟
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(2 * 60 * 1000);
    expect(MAX_COMMAND_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBeLessThanOrEqual(MAX_COMMAND_TIMEOUT_MS);
    expect(DEFAULT_KEEPALIVE_INTERVAL_MS).toBeGreaterThan(0);
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBeGreaterThan(0);
  });
});

describe('idle timer deferral contract', () => {
  it('setTimeout can be deferred while a synthetic pending flag is true', () => {
    vi.useFakeTimers();
    let pending = true;
    let disposed = false;
    let ticks = 0;

    const schedule = () => {
      setTimeout(() => {
        ticks += 1;
        if (pending) {
          schedule();
          return;
        }
        disposed = true;
      }, 1000);
    };

    schedule();
    vi.advanceTimersByTime(3500);
    expect(disposed).toBe(false);
    expect(ticks).toBe(3);

    pending = false;
    vi.advanceTimersByTime(1000);
    expect(disposed).toBe(true);

    vi.useRealTimers();
  });
});

afterEach(() => {
  vi.useRealTimers();
});
