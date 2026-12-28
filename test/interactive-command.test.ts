import { describe, expect, it } from 'vitest';
import {
  detectInteractiveCommand,
  detectInteractivePrompt,
} from '../src/index.js';

describe('detectInteractiveCommand', () => {
  it('blocks common editors and pagers', () => {
    expect(detectInteractiveCommand('vim /etc/hosts')).toMatch(/editor/i);
    expect(detectInteractiveCommand('sudo nano foo')).toMatch(/editor/i);
    expect(detectInteractiveCommand('less +F app.log')).toMatch(/pager/i);
  });

  it('blocks top/watch and bare REPLs', () => {
    expect(detectInteractiveCommand('top')).toMatch(/monitor/i);
    expect(detectInteractiveCommand('watch -n1 df')).toMatch(/watch/i);
    expect(detectInteractiveCommand('python3')).toMatch(/REPL/i);
    expect(detectInteractiveCommand('node')).toMatch(/REPL/i);
  });

  it('allows normal non-interactive commands', () => {
    expect(detectInteractiveCommand('ls -la')).toBeNull();
    expect(detectInteractiveCommand('python3 -c "print(1)"')).toBeNull();
    expect(detectInteractiveCommand('git status')).toBeNull();
    expect(detectInteractiveCommand('npm test')).toBeNull();
  });

  it('blocks nested ssh and password tools', () => {
    expect(detectInteractiveCommand('ssh other@host')).toMatch(/ssh/i);
    expect(detectInteractiveCommand('passwd')).toMatch(/password/i);
  });

  it('blocks git interactive flags (Claude-style rule)', () => {
    expect(detectInteractiveCommand('git rebase -i HEAD~3')).toMatch(/interactive|rebase/i);
    expect(detectInteractiveCommand('git add -i')).toMatch(/interactive|add/i);
    expect(detectInteractiveCommand('git clean -i')).toMatch(/interactive|clean/i);
  });

  it('allows non-interactive git', () => {
    expect(detectInteractiveCommand('git status')).toBeNull();
    expect(detectInteractiveCommand('git log --oneline -10')).toBeNull();
    expect(detectInteractiveCommand('git add src/index.ts')).toBeNull();
  });
});

describe('buildShellNonInteractiveInit', () => {
  it('exports editor/pager and noninteractive debian frontends', async () => {
    const { buildShellNonInteractiveInit } = await import('../src/index.js');
    const init = buildShellNonInteractiveInit();
    expect(init).toMatch(/GIT_EDITOR=true/);
    expect(init).toMatch(/PAGER=cat/);
    expect(init).toMatch(/DEBIAN_FRONTEND=noninteractive/);
    expect(init).toMatch(/stty -echo/);
  });
});

describe('buildTrackedCommand', () => {
  it('把命令、退出码和 marker 包进单个复合语句', async () => {
    const { buildTrackedCommand } = await import('../src/index.js');
    const out = buildTrackedCommand('set -e\necho hi', '__MCP_DONE__x__', '__mcp_rc_abc');
    expect(out).toBe(
      "{ set -e\necho hi\n}; __mcp_rc_abc=$?; printf '__MCP_DONE__x__%d\\n' \"$__mcp_rc_abc\"\n",
    );
    // 命令本身以换行结尾时不再额外插入空行
    expect(buildTrackedCommand('echo hi\n', 'M', 'R')).toBe(
      "{ echo hi\n}; R=$?; printf 'M%d\\n' \"$R\"\n",
    );
  });

  it('生成的语句能保留退出码和输出', async () => {
    const { buildTrackedCommand } = await import('../src/index.js');
    const { spawnSync } = await import('child_process');
    const marker = '__MCP_DONE__test__';
    const tracked = buildTrackedCommand('echo out-line\n(exit 7)', marker, '__mcp_rc_test');
    const res = spawnSync('bash', ['-c', tracked], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('out-line');
    expect(res.stdout).toContain(`${marker}7`);
  });
});

describe('detectInteractivePrompt', () => {
  it('detects password and yes/no tails', () => {
    expect(detectInteractivePrompt('Password: ')).toMatch(/password/i);
    expect(detectInteractivePrompt('Continue? [Y/n]\n')).toMatch(/Y\/n|confirmation/i);
    expect(detectInteractivePrompt('Are you sure (yes/no)? ')).toMatch(/yes\/no|confirmation/i);
  });

  it('returns null for normal command output', () => {
    expect(detectInteractivePrompt('total 12\ndrwxr-xr-x 2 user user 4096 .\n')).toBeNull();
  });
});
