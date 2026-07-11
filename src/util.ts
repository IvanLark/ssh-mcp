import { spawn } from 'child_process';

/** 非 0 仍作为工具成功返回，避免 Agent 把「命令失败」当成「通道挂了」 */
export function formatCommandResult(output: string, exitCode: number): string {
  if (exitCode === 0) {
    return output;
  }
  return `[exit_code=${exitCode}]\n${output}`;
}

/** 去掉 shell/PTY 常见控制序列与就绪标记，避免污染 Agent 可见输出 */
export function stripTerminalNoise(output: string): string {
  return output
    .replace(/__MCP_READY__[0-9a-f-]+__\s*/gi, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\r/g, '')
    .replace(/^\s*>\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(2)}MB`;
}

export function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function hasBinary(name: string): Promise<boolean> {
  try {
    const r = await runProcess('which', [name], 5_000);
    return r.code === 0 && r.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export function resolveSessionId(primary?: string, alias?: string): string | undefined {
  const value = (primary ?? alias)?.trim();
  return value ? value : undefined;
}
