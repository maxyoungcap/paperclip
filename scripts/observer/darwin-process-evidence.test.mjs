import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDarwinPs, parseDarwinLsof, inspectDarwinProcess } from './darwin-process-evidence.ts';

// Sanitized Darwin field-format examples based on the installed ps/lsof manuals,
// not live process captures. No argv, environment, credentials or OS sampling.
const start = Date.UTC(2026, 11, 1, 21, 30, 0), now = start + 5000;
const identity = (path, inode) => ({ path, device: '16777220', inode: String(inode) });
const expectation = () => ({ pid: 123, now, receiptLaunchAt: start + 500, approvedAccountingName: 'claude',
  executable: identity('/approved/bin/claude', 10001), marker: { kind: 'cwd', ...identity('/approved/worker', 12340) },
  log: { fd: 1, ...identity('/approved/worker/worker.jsonl', 99999) } });
const ps = (pid = 123, time = '21:30:00', name = 'claude') => Buffer.from(`  ${pid} Tue Dec  1 ${time} 2026 ${name}\n`);
const file = (fd, type, path, inode, device = '0x1000004') => `f${fd}\0t${type}\0D${device}\0i${inode}\0n${path}\0\n`;
const lsof = () => Buffer.from(`p123\0\n${file('txt', 'REG', '/approved/bin/claude', 10001)}${file('cwd', 'DIR', '/approved/worker', 12340)}${file('1', 'REG', '/approved/worker/worker.jsonl', 99999)}${file('2', 'REG', '/approved/worker/worker.jsonl', 99999)}`);
const result = stdout => ({ exitCode: 0, stdout });
const input = () => ({ platform: 'darwin', ...expectation() });

test('ps parser validates UTC calendar, PID and exact accounting name without returning command text', () => {
  const out = parseDarwinPs(ps(), expectation());
  assert.equal(out.verified, true); assert.equal(out.startedAt, start);
  assert.doesNotMatch(JSON.stringify(out), /claude|approved|command|argv/);
  for (const data of [ps(124), ps(123, '21:30:00', 'claude-extra'), Buffer.from('123 Mon Dec 1 21:30:00 2026 claude\n'),
    Buffer.from('123 Tue Dec 1 25:30:00 2026 claude\n'), Buffer.concat([ps(), ps()])]) {
    assert.equal(parseDarwinPs(data, expectation()).verified, false);
  }
});
test('lsof parser proves literal executable/cwd marker/log device-inode identities, not path substrings', () => {
  const out = parseDarwinLsof(lsof(), expectation()); assert.equal(out.verified, true);
  assert.doesNotMatch(JSON.stringify(out), /approved|worker|claude|99999/);
  for (const text of [lsof().toString().replace('i99999', 'i88888'), lsof().toString().replace('n/approved/worker\0', 'n/approved/worker-copy\0'),
    lsof().toString().replace('D0x1000004', 'D0x1000005'), lsof().toString() + file('1', 'REG', '/approved/worker/worker.jsonl', 99999),
    lsof().toString().replace('ftxt', 'fmem'), 'COMMAND PID USER NAME\nclaude 123 private secret\n']) {
    assert.equal(parseDarwinLsof(Buffer.from(text), expectation()).verified, false);
  }
});
test('inspector uses exactly fixed ps/lsof/ps argv, bounded clean execution options, no raw output', async () => {
  const calls = [];
  const runner = async (exe, args, options) => {
    calls.push({ exe, args: [...args], options }); return result(exe === '/bin/ps' ? ps() : lsof());
  };
  const out = await inspectDarwinProcess(input(), runner);
  assert.equal(out.identityMatched, true); assert.equal(out.startedAt, start);
  assert.deepEqual(calls.map(c => [c.exe, c.args]), [
    ['/bin/ps', ['-p', '123', '-o', 'pid=,lstart=,ucomm=']],
    ['/usr/sbin/lsof', ['-nP', '-b', '-a', '-p', '123', '-d', 'txt,cwd,1,2', '-F0pftDin']],
    ['/bin/ps', ['-p', '123', '-o', 'pid=,lstart=,ucomm=']],
  ]);
  for (const call of calls) {
    assert.equal(call.options.timeoutMs, 1000); assert.equal(call.options.maxOutputBytes, 65536);
    assert.deepEqual(call.options.env, { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
    assert.equal(call.options.signal instanceof AbortSignal, true);
  }
  assert.doesNotMatch(JSON.stringify(out), /approved|claude|worker|stdout|command|model|allowance/);
});
test('unsupported platform, no runner and malformed PID/marker never run a command', async () => {
  let calls = 0; const runner = async () => { calls++; return result(ps()); };
  for (const value of [{ ...input(), platform: 'linux' }, { ...input(), pid: '123; PRIVATE' }, { ...input(), pid: 1 },
    { ...input(), marker: { ...expectation().marker, kind: 'argv-substring' } }, { ...input(), executable: { ...expectation().executable, path: '/approved/../other' } }]) {
    assert.equal((await inspectDarwinProcess(value, runner)).identityMatched, false);
  }
  assert.equal((await inspectDarwinProcess(input())).identityMatched, false); assert.equal(calls, 0);
});
test('PID reuse/start mismatch across the snapshot and wrong receipt launch cannot verify identity', async () => {
  let calls = 0;
  const out = await inspectDarwinProcess(input(), async exe => result(exe === '/usr/sbin/lsof' ? lsof() : ++calls === 1 ? ps() : ps(123, '21:30:01')));
  assert.equal(out.identityMatched, false); assert.equal(out.reason, 'PROCESS_CHANGED');
  assert.equal((await inspectDarwinProcess({ ...input(), receiptLaunchAt: start - 10000 }, async () => result(ps()))).identityMatched, false);
});
test('runner errors, nonzero exit and oversize output stay controlled and never leak raw error text', async () => {
  for (const runner of [async () => { throw new Error('PRIVATE_CREDENTIAL'); }, async () => ({ exitCode: 1, stdout: Buffer.from('PRIVATE') }),
    async () => result(Buffer.alloc(65537, 65)), async () => ({ exitCode: 0, stdout: 'PRIVATE_STRING' })]) {
    const out = await inspectDarwinProcess(input(), runner); assert.equal(out.identityMatched, false);
    assert.doesNotMatch(JSON.stringify(out), /PRIVATE|AAAA/);
  }
});
test('deadline aborts an unresponsive injected runner without real-clock sleeps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false;
  const pending = inspectDarwinProcess(input(), async (_exe, _args, options) => {
    options.signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {});
  });
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(1000);
  const out = await pending; assert.equal(out.identityMatched, false); assert.equal(out.reason, 'RUNNER_TIMEOUT'); assert.equal(aborted, true);
});

test('physically pinned native claude.exe accounting name stays exact; old cli label or copied executable inode cannot match',async()=>{
 const native={...input(),approvedAccountingName:'claude.exe',executable:{...input().executable,path:'/approved/claude.exe'}};
 const nativePs=Buffer.from(ps().toString().replace(' claude\n',' claude.exe\n'));
 const nativeFiles=Buffer.from(lsof().toString().replace('n/approved/bin/claude\0','n/approved/claude.exe\0'));
 const runner=async exe=>result(exe==='/bin/ps'?nativePs:nativeFiles);
 assert.equal((await inspectDarwinProcess(native,runner)).identityMatched,true);
 assert.equal((await inspectDarwinProcess({...native,approvedAccountingName:'claude'},runner)).reason,'ACCOUNTING_NAME_MISMATCH');
 assert.equal((await inspectDarwinProcess({...native,executable:{...native.executable,inode:'1'}},runner)).identityMatched,false);
});
