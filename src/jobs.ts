import { mkdir, readFile, readdir, rm, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { JOBS_DIR, sleep } from './config.js';
import { shellSingleQuote } from './command.js';
import type { PersistentSession } from './session.js';

/** 本机保存的后台任务元数据（跨 MCP 重启保留） */
export type JobMeta = {
  jobId: string;
  hostId: string;
  sessionId: string;
  command: string;
  remoteDir: string;
  logPath: string;
  remotePidFile: string;
  remoteExitFile: string;
  createdAt: number;
};

export type JobStatus = {
  state: 'running' | 'exited' | 'dead';
  exitCode: number | null;
  pid: number | null;
  raw: string;
};

async function ensureJobsDir(): Promise<void> {
  await mkdir(JOBS_DIR, { recursive: true, mode: 0o700 });
}

function metaFile(jobId: string): string {
  return join(JOBS_DIR, `${jobId}.json`);
}

export async function saveJobMeta(meta: JobMeta): Promise<void> {
  await ensureJobsDir();
  await writeFile(metaFile(meta.jobId), JSON.stringify(meta, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export async function readJobMeta(jobId: string): Promise<JobMeta> {
  try {
    const raw = await readFile(metaFile(jobId), 'utf8');
    return JSON.parse(raw) as JobMeta;
  } catch {
    throw new Error(
      `Job '${jobId}' not found in local metadata (${metaFile(jobId)}). Use job action=list.`,
    );
  }
}

export async function listJobMeta(): Promise<JobMeta[]> {
  try {
    await ensureJobsDir();
    const entries = await readdir(JOBS_DIR);
    const metas: JobMeta[] = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await readFile(join(JOBS_DIR, name), 'utf8');
        metas.push(JSON.parse(raw) as JobMeta);
      } catch {
        // 跳过损坏条目
      }
    }
    metas.sort((a, b) => b.createdAt - a.createdAt);
    return metas;
  } catch {
    return [];
  }
}

function remoteDirExpr(jobId: string): string {
  return `$HOME/.ssh-mcp-jobs/${jobId}`;
}

function buildJobLauncher(jobId: string, command: string, cwd: string): string {
  const dir = remoteDirExpr(jobId);
  const inner = shellSingleQuote(command);
  // 真正的执行体：记录 PID、启动子命令、回收退出码并原子写 exit_code
  const wrapper = [
    `printf '%s\\n' "$$" > "${dir}/pid"`,
    `bash -c ${inner} > "${dir}/output.log" 2>&1 &`,
    'child=$!',
    'trap \'kill -TERM $child 2>/dev/null; wait $child 2>/dev/null; printf "143\\n" > "' + dir + '/exit_code.tmp"; mv "' + dir + '/exit_code.tmp" "' + dir + '/exit_code"; exit 143\' TERM INT',
    'wait $child',
    'ec=$?',
    `printf '%s\\n' "$ec" > "${dir}/exit_code.tmp"`,
    `mv "${dir}/exit_code.tmp" "${dir}/exit_code"`,
    'exit "$ec"',
  ].join('\n');
  const qWrapper = shellSingleQuote(wrapper);
  return [
    'umask 077',
    `mkdir -p "$HOME/.ssh-mcp-jobs"`,
    `chmod 700 "$HOME/.ssh-mcp-jobs" 2>/dev/null || true`,
    `mkdir -p "${dir}"`,
    `chmod 700 "${dir}" 2>/dev/null || true`,
    `cd ${shellSingleQuote(cwd)} || { echo "cd failed: ${cwd}" >&2; exit 1; }`,
    'if command -v setsid >/dev/null 2>&1; then',
    `  nohup setsid bash -c ${qWrapper} >/dev/null 2>&1 </dev/null &`,
    'else',
    `  nohup bash -c ${qWrapper} >/dev/null 2>&1 </dev/null &`,
    'fi',
    'sleep 0.2',
  ].join('\n');
}

export async function launchBackgroundJob(input: {
  session: PersistentSession;
  hostId: string;
  sessionId: string;
  command: string;
}): Promise<JobMeta> {
  const jobId = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const cwd = await input.session.getRemoteCwd();
  const launcher = buildJobLauncher(jobId, input.command, cwd);
  const result = await input.session.execute(launcher);
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to launch background job: ${result.output || `exit_code=${result.exitCode}`}`,
    );
  }
  const dir = `~/.ssh-mcp-jobs/${jobId}`;
  const meta: JobMeta = {
    jobId,
    hostId: input.hostId,
    sessionId: input.sessionId,
    command: input.command,
    remoteDir: dir,
    logPath: `${dir}/output.log`,
    remotePidFile: `${dir}/pid`,
    remoteExitFile: `${dir}/exit_code`,
    createdAt: Date.now(),
  };
  await saveJobMeta(meta);
  return meta;
}

export async function getJobStatus(
  session: PersistentSession,
  meta: JobMeta,
): Promise<JobStatus> {
  const dir = remoteDirExpr(meta.jobId);
  const cmd = [
    `d="${dir}"`,
    'if [ -f "$d/exit_code" ]; then',
    `  printf 'state=exited exit_code=%s\\n' "$(cat "$d/exit_code")"`,
    'else',
    '  pid=$(cat "$d/pid" 2>/dev/null || true)',
    '  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then',
    `    printf 'state=running pid=%s\\n' "$pid"`,
    '  else',
    `    printf 'state=dead pid=%s\\n' "\${pid:-?}"`,
    '  fi',
    'fi',
  ].join('\n');
  const { output } = await session.execute(cmd);
  const raw = output.trim();
  const stateMatch = raw.match(/state=(running|exited|dead)/);
  const codeMatch = raw.match(/exit_code=(-?\d+)/);
  const pidMatch = raw.match(/pid=(\d+)/);
  return {
    state: (stateMatch?.[1] as JobStatus['state']) ?? 'dead',
    exitCode: codeMatch ? Number.parseInt(codeMatch[1]!, 10) : null,
    pid: pidMatch ? Number.parseInt(pidMatch[1]!, 10) : null,
    raw,
  };
}

export async function getJobLogs(
  session: PersistentSession,
  meta: JobMeta,
  lines: number,
): Promise<{
  output: string;
  exitCode: number;
  outputFile?: string;
  outputBytes?: number;
  outputLines?: number;
}> {
  const dir = remoteDirExpr(meta.jobId);
  const limit = Math.max(1, Math.min(lines, 1000));
  const result = await session.execute(
    `if [ -f "${dir}/output.log" ]; then tail -n ${limit} -- "${dir}/output.log"; else echo "(no log file yet)"; fi`,
  );
  return result;
}

export async function killJob(
  session: PersistentSession,
  meta: JobMeta,
): Promise<string> {
  const dir = remoteDirExpr(meta.jobId);
  const cmd = [
    `d="${dir}"`,
    'pid=$(cat "$d/pid" 2>/dev/null || true)',
    'if [ -z "$pid" ]; then echo "no pid recorded"; exit 0; fi',
    'if [ -f "$d/exit_code" ]; then echo "already exited exit_code=$(cat "$d/exit_code")"; exit 0; fi',
    'kill -TERM -- "-$pid" 2>/dev/null || true',
    'pkill -TERM -P "$pid" 2>/dev/null || true',
    'kill -TERM "$pid" 2>/dev/null || true',
    'echo "sent TERM to pid=$pid"',
  ].join('\n');
  const { output } = await session.execute(cmd);
  return output.trim();
}

export async function waitJob(
  session: PersistentSession,
  meta: JobMeta,
  timeoutMs: number,
): Promise<{ status: JobStatus; timedOut: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let deadChecks = 0;
  while (true) {
    const status = await getJobStatus(session, meta);
    if (status.state === 'dead' && deadChecks < 2) {
      // 进程刚退出但 wrapper 可能还没写完 exit_code，稍等重查避免竞态
      deadChecks += 1;
      await sleep(250);
      continue;
    }
    if (status.state !== 'running') {
      return { status, timedOut: false };
    }
    if (Date.now() >= deadline) {
      return { status, timedOut: true };
    }
    await sleep(Math.min(1000, Math.max(100, deadline - Date.now())));
  }
}

/** 删除本地任务元数据文件 */
export async function removeJobMeta(jobId: string): Promise<void> {
  await rm(metaFile(jobId), { force: true });
}

/** 清理超过指定天数的任务：删除远端任务目录和本地元数据。返回清理结果摘要 */
export async function cleanOldJobs(
  resolveSession: (meta: JobMeta) => Promise<PersistentSession>,
  olderThanDays: number,
): Promise<{ cleaned: string[]; failed: Array<{ jobId: string; reason: string }> }> {
  const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
  const metas = await listJobMeta();
  const cleaned: string[] = [];
  const failed: Array<{ jobId: string; reason: string }> = [];
  for (const meta of metas) {
    if (meta.createdAt >= cutoff) continue;
    try {
      const session = await resolveSession(meta);
      const dir = remoteDirExpr(meta.jobId);
      await session.execute(`rm -rf "${dir}"`);
      await removeJobMeta(meta.jobId);
      cleaned.push(meta.jobId);
    } catch (err: any) {
      failed.push({ jobId: meta.jobId, reason: err?.message ?? String(err) });
    }
  }
  return { cleaned, failed };
}
