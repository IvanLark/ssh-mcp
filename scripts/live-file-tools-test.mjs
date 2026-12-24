#!/usr/bin/env node
/**
 * 远端实机冒烟测试（仅操作 /tmp 下临时目录，用完删除）
 *
 * 安全约束：
 * - 只连接 hosts.json 里指定的 host
 * - 只在 /tmp/ssh-mcp-test-<uuid>/ 下创建/读写/删除
 * - 清理命令写死为 rm -rf -- '<绝对tmp路径>'，路径前缀校验失败则不清理
 *
 * 用法：
 *   node scripts/live-file-tools-test.mjs
 */
import { randomUUID } from 'crypto';
import { readFile, writeFile, mkdir, rm, mkdtemp } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { resolve, join } from 'path';

process.env.SSH_MCP_DISABLE_MAIN = '1';

const HOST_ID = process.env.SSH_MCP_TEST_HOST_ID;
if (!HOST_ID) {
  console.error('请先设置环境变量 SSH_MCP_TEST_HOST_ID 为 ~/.ssh-mcp/hosts.json 中的 host id');
  process.exit(1);
}
const TMP_ROOT = `/tmp/ssh-mcp-test-${randomUUID().slice(0, 8)}`;

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function isSafeTmp(path) {
  return typeof path === 'string' && path.startsWith('/tmp/ssh-mcp-test-') && !path.includes('..');
}

async function safeCleanup(session, tmpRoot) {
  if (!isSafeTmp(tmpRoot)) {
    console.error('REFUSE cleanup: path not under /tmp/ssh-mcp-test-:', tmpRoot);
    return;
  }
  const { exitCode, output } = await session.execute(
    `rm -rf -- '${tmpRoot}' && test ! -e '${tmpRoot}' && echo CLEAN_OK`,
  );
  console.log('cleanup exit=', exitCode, 'out=', String(output).slice(0, 200));
  return exitCode === 0 && String(output).includes('CLEAN_OK');
}

async function main() {
  assert(isSafeTmp(TMP_ROOT), 'TMP_ROOT must be under /tmp/ssh-mcp-test-');

  const {
    getOrCreateSession,
    disposeAllSessions,
    activeSessions,
    applyExactEdit,
    formatReadOutput,
    formatCommandResult,
  } = await import('../build/index.js');

  section('local pure functions');
  assert(applyExactEdit('a b a', 'b', 'c').content === 'a c a', 'applyExactEdit unique');
  assert(formatReadOutput('x\ny\n', 1, 10).text.includes('1: x'), 'formatReadOutput');
  assert(formatCommandResult('ok', 0) === 'ok', 'formatCommandResult ok');
  assert(formatCommandResult('fail', 1).startsWith('[exit_code=1]'), 'formatCommandResult fail');
  console.log('local pure functions OK');

  const hostsFile = resolve(homedir(), '.ssh-mcp/hosts.json');
  const hostsJson = JSON.parse(await readFile(hostsFile, 'utf8'));
  const host = hostsJson.hosts.find((h) => h.id === HOST_ID);
  assert(host, `host ${HOST_ID} not in ${hostsFile}`);

  const keyPath = host.keyPath.startsWith('~')
    ? host.keyPath.replace(/^~/, homedir())
    : host.keyPath;
  const privateKey = await readFile(keyPath, 'utf8');
  const config = {
    host: host.host,
    port: host.port ?? 22,
    username: host.username,
    privateKey,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    readyTimeout: 30_000,
  };

  const sessionId = `live-test-${randomUUID().slice(0, 8)}`;
  console.log(`host_id=${HOST_ID}`);
  console.log(`ssh=${host.username}@${host.host}:${host.port ?? 22}`);
  console.log(`session_id=${sessionId}`);
  console.log(`tmp_root=${TMP_ROOT}  (ONLY this tree will be created/removed)`);

  let session;
  try {
    section('start-session / connect');
    session = await getOrCreateSession(sessionId, HOST_ID, config, true);
    const info = session.getInfo();
    console.log('connected:', JSON.stringify({
      state: info.state,
      host: info.host,
      user: info.username,
      cwd: info.remoteCwd,
    }));
    assert(info.state === 'connected', 'session should be connected');

    section('exec: mkdir only under /tmp/ssh-mcp-test-*');
    const mk = await session.execute(
      `mkdir -p '${TMP_ROOT}/subdir' && chmod 700 '${TMP_ROOT}' && echo MKOK`,
    );
    console.log('mkdir exit=', mk.exitCode, 'out=', mk.output.slice(0, 200));
    assert(mk.exitCode === 0 && mk.output.includes('MKOK'), 'mkdir temp dir');

    section('list-dir');
    const listing1 = await session.listRemoteDir(TMP_ROOT);
    console.log(listing1);
    assert(listing1.includes('subdir/'), 'list-dir should show subdir/');

    section('write-file');
    const samplePath = `${TMP_ROOT}/sample.txt`;
    const writeRes = await session.writeRemoteFile(
      samplePath,
      'line one\nline two\nconst value = 1;\n',
      { createDirs: true },
    );
    console.log(writeRes);
    assert(writeRes.includes('created') || writeRes.includes('updated'), 'write-file result');
    assert(writeRes.includes(samplePath), 'write-file path echo');

    section('read-file');
    const readRes = await session.readRemoteFile(samplePath);
    console.log(readRes);
    assert(readRes.includes('1: line one'), 'read line 1');
    assert(readRes.includes('3: const value = 1;'), 'read line 3');

    section('read-file offset/limit');
    const readSlice = await session.readRemoteFile(samplePath, { offset: 2, limit: 1 });
    console.log(readSlice);
    assert(readSlice.includes('2: line two'), 'offset/limit');

    section('edit-file exact replace');
    const editRes = await session.editRemoteFile(
      samplePath,
      'const value = 1;',
      'const value = 42;',
      false,
    );
    console.log(editRes);
    assert(editRes.includes('replacements=1'), 'one replacement');

    const afterEdit = await session.readRemoteFile(samplePath);
    console.log(afterEdit);
    assert(afterEdit.includes('const value = 42;'), 'edit applied');
    assert(!afterEdit.includes('const value = 1;'), 'old string gone');

    section('edit-file not unique should fail');
    await session.writeRemoteFile(`${TMP_ROOT}/dup.txt`, 'aa\naa\n');
    let failedUnique = false;
    try {
      await session.editRemoteFile(`${TMP_ROOT}/dup.txt`, 'aa', 'bb', false);
    } catch (e) {
      failedUnique = true;
      console.log('expected error:', e.message);
    }
    assert(failedUnique, 'non-unique edit should fail');

    section('edit-file replace_all');
    const allRes = await session.editRemoteFile(`${TMP_ROOT}/dup.txt`, 'aa', 'bb', true);
    console.log(allRes);
    const dupRead = await session.readRemoteFile(`${TMP_ROOT}/dup.txt`);
    console.log(dupRead);
    assert(dupRead.includes('bb'), 'replace_all worked');
    assert(!dupRead.includes('aa'), 'old gone after replace_all');

    section('write-file nested dirs');
    const nested = `${TMP_ROOT}/a/b/c/nested.txt`;
    const nestWrite = await session.writeRemoteFile(nested, 'nested-ok\n', { createDirs: true });
    console.log(nestWrite);
    const nestRead = await session.readRemoteFile(nested);
    assert(nestRead.includes('nested-ok'), 'nested write/read');

    section('exec non-zero still keeps session');
    const bad = await session.execute(`ls '${TMP_ROOT}/does-not-exist-xyz'`);
    console.log(
      'exit=',
      bad.exitCode,
      'formatted=',
      formatCommandResult(bad.output, bad.exitCode).slice(0, 200),
    );
    assert(bad.exitCode !== 0, 'missing path should fail');
    const still = await session.execute(`test -d '${TMP_ROOT}' && echo STILL_OK`);
    assert(still.exitCode === 0 && still.output.includes('STILL_OK'), 'session still alive');

    section('list-dir after writes');
    const listing2 = await session.listRemoteDir(TMP_ROOT);
    console.log(listing2);
    assert(listing2.includes('sample.txt'), 'sample.txt listed');

    section('resolve path');
    const cwd = await session.getRemoteCwd();
    console.log('remoteCwd=', cwd);
    const resolved = await session.resolveRemotePath(samplePath);
    console.log('resolved=', resolved);
    assert(resolved === samplePath || resolved.endsWith('/sample.txt'), `resolved=${resolved}`);

    section('glob **/*.txt under tmp');
    // 再写一个便于匹配的文件
    await session.writeRemoteFile(`${TMP_ROOT}/note.md`, 'alpha beta gamma\nfindme-unique-token\n');
    const globRes = await session.globRemote({
      pattern: '**/*.txt',
      path: TMP_ROOT,
      headLimit: 50,
    });
    console.log(globRes);
    assert(globRes.includes('sample.txt'), 'glob finds sample.txt');
    assert(globRes.includes('dup.txt') || globRes.includes('nested.txt'), 'glob finds other txt');

    section('glob *.md');
    const globMd = await session.globRemote({
      pattern: '*.md',
      path: TMP_ROOT,
      headLimit: 20,
    });
    console.log(globMd);
    assert(globMd.includes('note.md'), 'glob finds note.md');

    section('grep unique token');
    const grepRes = await session.grepRemote({
      pattern: 'findme-unique-token',
      path: TMP_ROOT,
      headLimit: 20,
    });
    console.log(grepRes);
    assert(grepRes.includes('findme-unique-token'), 'grep finds token');
    assert(grepRes.includes('note.md'), 'grep shows file path');

    section('grep with include filter');
    const grepInc = await session.grepRemote({
      pattern: 'const value',
      path: TMP_ROOT,
      include: '*.txt',
      headLimit: 20,
    });
    console.log(grepInc);
    assert(grepInc.includes('sample.txt') || grepInc.includes('const value'), 'grep include works');

    section('grep no match');
    const grepNone = await session.grepRemote({
      pattern: 'this-token-should-never-exist-zzz-999',
      path: TMP_ROOT,
      headLimit: 10,
    });
    console.log(grepNone);
    assert(/no matches/i.test(grepNone), 'grep empty result');

    // ---- upload / download（本机 /tmp ↔ 远端 /tmp）----
    const localStaging = await mkdtemp(join(tmpdir(), 'ssh-mcp-xfer-'));
    console.log(`local_staging=${localStaging}`);
    try {
      section('upload single file');
      const localFile = join(localStaging, 'upload-me.txt');
      await writeFile(localFile, 'upload-payload-hello\n');
      const up1 = await session.uploadLocal(localFile, `${TMP_ROOT}/from-local.txt`);
      console.log(up1);
      assert(up1.includes('uploaded'), 'upload result');
      assert(up1.includes('from-local.txt') || up1.includes('bytes='), 'upload path/bytes');
      const remoteRead = await session.readRemoteFile(`${TMP_ROOT}/from-local.txt`);
      assert(remoteRead.includes('upload-payload-hello'), 'uploaded content readable');

      section('upload directory recursive');
      const localDir = join(localStaging, 'pkg');
      await mkdir(join(localDir, 'nested'), { recursive: true });
      await writeFile(join(localDir, 'a.txt'), 'A');
      await writeFile(join(localDir, 'nested', 'b.txt'), 'B-content');
      const remotePkg = `${TMP_ROOT}/uploaded-pkg`;
      const upDir = await session.uploadLocal(localDir, remotePkg, {
        recursive: true,
      });
      console.log(upDir);
      assert(upDir.includes('uploaded'), 'upload dir');
      const globAfter = await session.globRemote({
        pattern: '**/b.txt',
        path: remotePkg,
        headLimit: 20,
      });
      console.log(globAfter);
      assert(globAfter.includes('b.txt'), 'uploaded nested file present');

      section('download file to local /tmp');
      const dlFile = join(localStaging, 'downloaded.txt');
      const dl1 = await session.downloadRemote(`${TMP_ROOT}/from-local.txt`, dlFile);
      console.log(dl1);
      assert(dl1.includes('downloaded'), 'download result');
      const dlContent = await readFile(dlFile, 'utf8');
      assert(dlContent.includes('upload-payload-hello'), 'download content matches');

      section('download directory recursive');
      const dlDir = join(localStaging, 'dl-tree');
      // 下载到尚不存在的本地目录路径
      const dl1dir = await session.downloadRemote(remotePkg, dlDir, { recursive: true });
      console.log(dl1dir);
      assert(dl1dir.includes('downloaded'), 'directory download');
      // 内容应在 dlDir 下（或 dlDir/uploaded-pkg 若目标已是目录）
      const { readdir: rd } = await import('fs/promises');
      async function findFile(root, name) {
        const entries = await rd(root, { withFileTypes: true });
        for (const e of entries) {
          const full = join(root, e.name);
          if (e.isFile() && e.name === name) return full;
          if (e.isDirectory()) {
            const hit = await findFile(full, name);
            if (hit) return hit;
          }
        }
        return null;
      }
      const foundB = await findFile(dlDir, 'b.txt');
      console.log('found b.txt at', foundB);
      assert(foundB, 'downloaded nested b.txt exists locally');
    } finally {
      await rm(localStaging, { recursive: true, force: true });
      console.log('local staging removed');
    }

    section('cleanup remote temp dir ONLY');
    const cleaned = await safeCleanup(session, TMP_ROOT);
    assert(cleaned, 'temp dir removed');

    section('close-session');
    session.dispose('live-test done');
    activeSessions.delete(sessionId);
    console.log('session disposed');

    console.log('\n✅ ALL LIVE TESTS PASSED');
    console.log(`Only touched and removed: ${TMP_ROOT}`);
  } catch (err) {
    console.error('\n❌ LIVE TEST FAILED:', err);
    try {
      if (session) await safeCleanup(session, TMP_ROOT);
    } catch (e) {
      console.error('cleanup failed:', e.message);
    }
    try {
      disposeAllSessions('live-test error');
    } catch {
      // ignore
    }
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
