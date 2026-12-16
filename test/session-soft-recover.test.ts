import { describe, expect, it } from 'vitest';
import {
  softRecoverOutcome,
  shouldPingBeforeExec,
  DEFAULT_COMMAND_IDLE_STALL_MS,
  SHELL_HEALTH_PING_TIMEOUT_MS,
  SHELL_HEALTH_PING_INTERVAL_MS,
  SHELL_SOFT_RECOVER_WAIT_MS,
} from '../src/index.js';

describe('softRecoverOutcome', () => {
  it('keeps session when stream alive and ping ok', () => {
    expect(softRecoverOutcome({ streamAlive: true, pingOk: true })).toBe('keep');
  });

  it('hard-disconnects when stream is dead', () => {
    expect(softRecoverOutcome({ streamAlive: false, pingOk: true })).toBe('hard');
    expect(softRecoverOutcome({ streamAlive: false, pingOk: false })).toBe('hard');
  });

  it('hard-disconnects when ping fails', () => {
    expect(softRecoverOutcome({ streamAlive: true, pingOk: false })).toBe('hard');
  });
});

describe('shouldPingBeforeExec', () => {
  const interval = 45_000;

  it('pings when never healthy', () => {
    expect(shouldPingBeforeExec(0, 1_000_000, interval)).toBe(true);
  });

  it('skips ping within interval after last healthy', () => {
    const last = 1_000_000;
    expect(shouldPingBeforeExec(last, last + 10_000, interval)).toBe(false);
  });

  it('pings when idle exceeds interval', () => {
    const last = 1_000_000;
    expect(shouldPingBeforeExec(last, last + interval, interval)).toBe(true);
    expect(shouldPingBeforeExec(last, last + interval + 1, interval)).toBe(true);
  });
});

describe('stability defaults', () => {
  it('disables idle stall by default so silent long commands are only governed by timeout', () => {
    if (!process.env.SSH_MCP_COMMAND_IDLE_STALL_MS) {
      expect(DEFAULT_COMMAND_IDLE_STALL_MS).toBe(0);
    }
  });

  it('exports positive soft-recover and ping defaults', () => {
    expect(SHELL_HEALTH_PING_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SHELL_HEALTH_PING_INTERVAL_MS).toBeGreaterThan(0);
    expect(SHELL_SOFT_RECOVER_WAIT_MS).toBeGreaterThan(0);
    // ping 间隔应长于 soft-recover 等待，避免刚恢复又立刻打满 ping
    expect(SHELL_HEALTH_PING_INTERVAL_MS).toBeGreaterThan(SHELL_SOFT_RECOVER_WAIT_MS);
  });
});
