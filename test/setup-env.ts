import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// 每个测试 worker 使用隔离的临时目录，避免污染真实 ~/.ssh-mcp
const root = mkdtempSync(join(tmpdir(), 'ssh-mcp-test-'));
process.env.SSH_MCP_OUTPUTS_DIR = join(root, 'outputs');
process.env.SSH_MCP_JOBS_DIR = join(root, 'jobs');

process.on('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
