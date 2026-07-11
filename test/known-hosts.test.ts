import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { getHostKeyPolicy } from '../src/config.js';

describe('known-hosts policy helpers', () => {
  it('sha256 fingerprint is stable base64', () => {
    const key = Buffer.from('fake-ssh-host-key-bytes');
    const fp = createHash('sha256').update(key).digest('base64');
    expect(fp.length).toBeGreaterThan(10);
    expect(createHash('sha256').update(key).digest('base64')).toBe(fp);
  });

  it('getHostKeyPolicy defaults and maps env', () => {
    const prev = process.env.SSH_MCP_HOST_KEY_POLICY;
    try {
      delete process.env.SSH_MCP_HOST_KEY_POLICY;
      expect(getHostKeyPolicy()).toBe('accept-new');

      process.env.SSH_MCP_HOST_KEY_POLICY = 'strict';
      expect(getHostKeyPolicy()).toBe('strict');
      process.env.SSH_MCP_HOST_KEY_POLICY = 'off';
      expect(getHostKeyPolicy()).toBe('off');
      process.env.SSH_MCP_HOST_KEY_POLICY = 'accept-new';
      expect(getHostKeyPolicy()).toBe('accept-new');
    } finally {
      if (prev === undefined) delete process.env.SSH_MCP_HOST_KEY_POLICY;
      else process.env.SSH_MCP_HOST_KEY_POLICY = prev;
    }
  });
});
