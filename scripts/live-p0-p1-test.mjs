#!/usr/bin/env node
/**
 * P0/P1 实机冒烟（需先设置 SSH_MCP_TEST_HOST_ID）
 *
 * 安全约束：
 * - 只连 hosts.json 里已配置的 host
 * - 远端只动 /tmp/ssh-mcp-test-<uuid>/
 * - 本机上传只写 os.tmpdir() 下临时目录
 * - 结束必做 cleanup；路径前缀不对则拒绝 rm
 *
 * 用法：
 *   SSH_MCP_TEST_HOST_ID='<host id>' node scripts/live-p0-p1-test.mjs
 */
import { randomUUID } from 'crypto';
import { writeFile, mkdir, rm, mkdtemp, readFile } from 'fs/promises';
import { tmpdir, homedir } from 'os';
import { join, resolve } from 'path';

process.env.SSH_MCP_DISABLE_MAIN = '1';
// 实机 stall 测得快一点（只影响本进程）
process.env.SSH_MCP_COMMAND_IDLE_STALL_MS = process.env.SSH_MCP_COMMAND_IDLE_STALL_MS || '8000';
process.env.SSH_MCP_HOST_KEY_POLICY = process.env.SSH_MCP_HOST_KEY_POLICY || 'accept-new';

const HOST_ID = process.env.SSH_MCP_TEST_HOST_ID;
if (!HOST_ID) {
  console.error('请先设置环境变量 SSH_MCP_TEST_HOST_ID 为 ~/.ssh-mcp/hosts.json 中的 host id');
  process.exit(1);
}
const REMOTE_TMP = `/tmp/ssh-mcp-test-${randomUUID().slice(0, 8)}`;

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function isSafeRemoteTmp(path) {
  return typeof path === 'string' && path.startsWith('/tmp/ssh-mcp-test-') && !path.includes('..');
}

async function safeCleanup(session, remoteTmp) {
  if (!isSafeRemoteTmp(remoteTmp)) {
    console.error('REFUSE cleanup:', remoteTmp);
    return false;
  }
  const { exitCode, output } = await session.execute(
    `rm -rf -- '${remoteTmp}' && test ! -e '${remoteTmp}' && echo CLEAN_OK`,
  );
  const ok = exitCode === 0 && String(output).includes('CLEAN_OK');
  console.log('cleanup', ok ? 'OK' : `FAIL exit=${exitCode} out=${String(output).slice(0, 200)}`);
  return ok;
}

async function expectReject(fn, re, label) {
  try {
    await fn();
    throw new Error(`${label}: expected reject, but succeeded`);
  } catch (err) {
    const msg = err?.message ?? String(err);
    if (re.test(msg)) {
      console.log(`OK reject: ${label} → ${msg.slice(0, 160)}`);
      return;
    }
    throw new Error(`${label}: rejected but message mismatch: ${msg}`);
  }
}

async function main() {
  assert(isSafeRemoteTmp(REMOTE_TMP), 'REMOTE_TMP unsafe');

  const {
    getOrCreateSession,
    disposeAllSessions,
    activeSessions,
    detectInteractiveCommand,
  } = await import('../build/index.js');
  const { getHostConfig } = await import('../build/hosts.js');

  section('0) local interactive detector');
  assert(detectInteractiveCommand('vim /tmp/x'), 'vim should be interactive');
  assert(!detectInteractiveCommand('echo hi'), 'echo should pass');
  console.log('local detector OK');

  section('1) host config + host key policy');
  const hostsFile = resolve(homedir(), '.ssh-mcp/hosts.json');
  const hostsJson = JSON.parse(await readFile(hostsFile, 'utf8'));
  const host = hostsJson.hosts.find((h) => h.id === HOST_ID);
  assert(host, `host ${HOST_ID} not in hosts.json`);
  console.log(`host_id=${HOST_ID} host=${host.host}:${host.port ?? 22} user=${host.username}`);
  console.log(`policy=${process.env.SSH_MCP_HOST_KEY_POLICY} stallMs=${process.env.SSH_MCP_COMMAND_IDLE_STALL_MS}`);

  const config = await getHostConfig(HOST_ID);
  assert(typeof config.hostVerifier === 'function' || process.env.SSH_MCP_HOST_KEY_POLICY === 'off',
    'hostVerifier should be attached unless policy=off');
  console.log('getHostConfig OK (hostVerifier present)');

  section('2) start session');
  const sessionId = `live-p0p1-${randomUUID().slice(0, 8)}`;
  const session = await getOrCreateSession(sessionId, HOST_ID, config, true);
  const info = session.getInfo();
  console.log(`session=${sessionId} state=${info.state} cwd=${info.remoteCwd ?? 'n/a'}`);

  let localTmp = null;
  try {
    section('3) safe mkdir under /tmp only');
    {
      const { exitCode, output } = await session.execute(
        `mkdir -p '${REMOTE_TMP}' && echo ${REMOTE_TMP} && pwd`,
      );
      assert(exitCode === 0, `mkdir failed: ${output}`);
      console.log('remote tmp:', REMOTE_TMP);
    }

    section('4) plain exec');
    {
      const { exitCode, output } = await session.execute('echo p0p1-live-ok && uname -s');
      assert(exitCode === 0, `echo failed: ${output}`);
      assert(String(output).includes('p0p1-live-ok'), 'missing marker in output');
      console.log(String(output).trim().slice(0, 200));
    }

    section('5) interactive command static reject');
    await expectReject(
      () => session.execute('vim /tmp/x'),
      /interactive|editor|Refusing/i,
      'vim',
    );
    await expectReject(
      () => session.execute('less /etc/hosts'),
      /interactive|pager|Refusing/i,
      'less',
    );
    await expectReject(
      () => session.execute('top'),
      /interactive|monitor|Refusing/i,
      'top',
    );

    section('6) idle stall (silent sleep > stall)');
    {
      // 无任何输出的 sleep，应在 stallMs 左右失败，而不是拖满 command timeout
      const t0 = Date.now();
      await expectReject(
        () => session.execute('sleep 120', { timeoutMs: 180_000 }),
        /stall|stuck|interactive|timeout|no output/i,
        'sleep 120 silent',
      );
      const elapsed = Date.now() - t0;
      console.log(`stall elapsed=${elapsed}ms (expect roughly ~stall, not 180s)`);
      assert(elapsed < 60_000, `stall too slow: ${elapsed}ms`);
      // sleep 会把 transport 重置，确保还能用
      const session2 = await getOrCreateSession(sessionId, HOST_ID, config, false);
      const { exitCode, output } = await session2.execute('echo after-stall');
      assert(exitCode === 0 && String(output).includes('after-stall'), `reconnect after stall failed: ${output}`);
      console.log('reconnect after stall OK');
    }

    // re-get session handle after possible reconnect
    const s = activeSessions.get(sessionId);
    assert(s, 'session missing after stall');

    section('7) file tools in remote tmp');
    {
      await s.writeRemoteFile(`${REMOTE_TMP}/hello.txt`, 'line1\nline2\n');
      const read = await s.readRemoteFile(`${REMOTE_TMP}/hello.txt`);
      assert(String(read).includes('line1'), `read failed: ${read}`);
      await s.editRemoteFile(`${REMOTE_TMP}/hello.txt`, 'line2', 'LINE2');
      const read2 = await s.readRemoteFile(`${REMOTE_TMP}/hello.txt`);
      assert(String(read2).includes('LINE2'), `edit failed: ${read2}`);
      const listing = await s.listRemoteDir(REMOTE_TMP);
      assert(String(listing).includes('hello.txt'), `list failed: ${listing}`);
      console.log('read/write/edit/list OK');
    }

    section('8) upload small file (local tmp → remote tmp)');
    {
      localTmp = await mkdtemp(join(tmpdir(), 'ssh-mcp-local-'));
      const localFile = join(localTmp, 'up.txt');
      await writeFile(localFile, 'upload-body\n', 'utf8');
      const up = await s.uploadLocal(localFile, `${REMOTE_TMP}/up.txt`);
      console.log(up);
      const { exitCode, output } = await s.execute(`cat '${REMOTE_TMP}/up.txt'`);
      assert(exitCode === 0 && String(output).includes('upload-body'), `upload verify failed: ${output}`);
      console.log('upload OK');
    }

    section('9) known_hosts pin file');
    {
      const pinPath = resolve(homedir(), '.ssh-mcp/known_hosts.json');
      try {
        const raw = await readFile(pinPath, 'utf8');
        const pins = JSON.parse(raw);
        const found = (pins.hosts || []).some(
          (h) => h.host === host.host && Number(h.port ?? 22) === Number(host.port ?? 22),
        );
        assert(found, `no pin for ${host.host} in known_hosts.json`);
        console.log('known_hosts pin present for', host.host);
      } catch (err) {
        throw new Error(`read known_hosts.json failed: ${err?.message ?? err}`);
      }
    }

    section('10) cleanup remote tmp');
    {
      const ok = await safeCleanup(s, REMOTE_TMP);
      assert(ok, 'cleanup failed');
    }

    console.log('\n==============================');
    console.log('ALL LIVE P0/P1 CHECKS PASSED');
    console.log('==============================\n');
  } finally {
    try {
      if (activeSessions.has(sessionId)) {
        const s = activeSessions.get(sessionId);
        if (s && isSafeRemoteTmp(REMOTE_TMP)) {
          await safeCleanup(s, REMOTE_TMP).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }
    disposeAllSessions('live-p0p1 teardown');
    if (localTmp) {
      await rm(localTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

main().catch((err) => {
  console.error('\nLIVE TEST FAILED:', err?.message ?? err);
  process.exit(1);
});
