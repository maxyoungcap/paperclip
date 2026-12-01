import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
// Missing feature fallback lets RED exercise intended behavior, not an import error.
const { createDarwinRunner } = await import('./darwin-runner.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return { createDarwinRunner: () => async () => { throw Object.assign(new Error('RUNNER_NOT_IMPLEMENTED'), { code: 'RUNNER_NOT_IMPLEMENTED' }); } };
});
const ps = ['-p', '123', '-o', 'pid=,lstart=,ucomm='];
const lsof = ['-nP', '-b', '-a', '-p', '123', '-d', 'txt,cwd,1,2', '-F0pftDin'];
const options = signal => ({ timeoutMs: 1000, maxOutputBytes: 65536, signal: signal ?? new AbortController().signal,
  env: { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
function fixture(onSpawn = () => {}) {
  const calls = [], children = [];
  const spawn = (exe, args, opts) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = null; child.stdin = null; child.pid = 900;
    child.kills = []; child.kill = signal => { child.kills.push(signal); return true; };
    calls.push({ exe, args, opts }); children.push(child); onSpawn(child); return child;
  };
  return { calls, children, runner: createDarwinRunner(spawn) };
}
const close = (child, code = 0, signal = null) => child.emit('close', code, signal);
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.message === code);

test('exact requests produce bounded bytes only after child close, using clean non-shell/no-stdin/discard-stderr execution', async () => {
  for (const [exe, args] of [['/bin/ps', ps], ['/usr/sbin/lsof', lsof]]) {
    const f = fixture(); const pending = f.runner(exe, args, options()); const child = f.children[0];
    child.stdout.write(Buffer.from([0, 65, 255])); child.emit('exit', 0, null);
    let settled = false; pending.then(() => { settled = true; }); await Promise.resolve(); assert.equal(settled, false);
    close(child); const result = await pending;
    assert.equal(result.exitCode, 0); assert.deepEqual([...result.stdout], [0, 65, 255]);
    assert.deepEqual(f.calls[0], { exe, args, opts: { shell: false, stdio: ['ignore', 'pipe', 'ignore'],
      env: { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } } });
    assert.deepEqual(child.kills, []); assert.equal(child.listenerCount('close'), 0); assert.equal(child.stdout.listenerCount('data'), 0);
  }
});
test('program, flags, PID, limit and environment drift reject before spawn', async () => {
  const f = fixture();
  for (const [exe, args, opts] of [
    ['/bin/sh', ps, options()], ['/bin/ps', ['-p', '123', '-o', 'command='], options()],
    ['/bin/ps', ['-p', '01', '-o', 'pid=,lstart=,ucomm='], options()],
    ['/bin/ps', ['-p', '1', '-o', 'pid=,lstart=,ucomm='], options()],
    ['/bin/ps', ['-p', '2147483648', '-o', 'pid=,lstart=,ucomm='], options()],
    ['/bin/ps', [...ps, '-e'], options()], ['/usr/sbin/lsof', [...lsof.slice(0, -1), '-Fpc'], options()],
    ['/bin/ps', ps, { ...options(), timeoutMs: 1001 }], ['/bin/ps', ps, { ...options(), maxOutputBytes: 65537 }],
    ['/bin/ps', ps, { ...options(), env: { ...options().env, PRIVATE_TOKEN: 'not-forwarded' } }],
    ['/bin/ps', ps, { ...options(), env: { ...options().env, TZ: 'local' } }],
    ['/bin/ps', ps, { ...options(), signal: {} }],
  ]) await rejects(f.runner(exe, args, opts), 'INVALID_REQUEST');
  assert.equal(f.calls.length, 0);
});
test('already aborted signal never spawns', async () => {
  const f = fixture(), c = new AbortController(); c.abort('PRIVATE');
  await rejects(f.runner('/bin/ps', ps, options(c.signal)), 'ABORTED'); assert.equal(f.calls.length, 0);
});
test('capture permits 65536 bytes and refuses 65537 during capture, killing only owned child and waiting for close', async () => {
  const f = fixture(); const okay = f.runner('/bin/ps', ps, options()); f.children[0].stdout.write(Buffer.alloc(65536, 65)); close(f.children[0]);
  assert.equal((await okay).stdout.byteLength, 65536);
  const failed = f.runner('/bin/ps', ps, options()), child = f.children[1];
  child.stdout.write(Buffer.alloc(65536)); child.stdout.write(Buffer.from([1]));
  assert.deepEqual(child.kills, ['SIGKILL']); close(child, null, 'SIGKILL'); await rejects(failed, 'OUTPUT_LIMIT');
  assert.equal(child.stdout.listenerCount('data'), 0);
});
test('abort clears buffered output, kills exact child once and only resolves failure after closure', async () => {
  const f = fixture(), c = new AbortController(), pending = f.runner('/bin/ps', ps, options(c.signal)), child = f.children[0];
  child.stdout.write('PRIVATE'); c.abort('PRIVATE'); c.abort(); assert.deepEqual(child.kills, ['SIGKILL']);
  close(child, null, 'SIGKILL'); await rejects(pending, 'ABORTED'); assert.equal(child.listenerCount('error'), 0);
});
test('unresponsive child deadline is bounded and failure never claims cleanup established', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const f = fixture(), pending = f.runner('/bin/ps', ps, options()), child = f.children[0];
  const rejected = rejects(pending, 'CLEANUP_UNCONFIRMED'); t.mock.timers.tick(1000); await rejected;
  assert.deepEqual(child.kills, ['SIGKILL']); assert.equal(child.listenerCount('close'), 0); assert.equal(child.stdout.listenerCount('data'), 0);
});
test('abort without child close is also bounded and cannot return aborted-as-reaped', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const f = fixture(), c = new AbortController(), pending = f.runner('/bin/ps', ps, options(c.signal));
  c.abort(); const rejected = rejects(pending, 'CLEANUP_UNCONFIRMED'); t.mock.timers.tick(1000); await rejected; assert.deepEqual(f.children[0].kills, ['SIGKILL']);
});
test('spawn exceptions, child errors and signalled close produce controlled errors without diagnostic text', async () => {
  await rejects(createDarwinRunner(() => { throw new Error('PRIVATE'); })('/bin/ps', ps, options()), 'SPAWN_FAILED');
  const f = fixture(), pending = f.runner('/bin/ps', ps, options()); f.children[0].emit('error', new Error('PRIVATE')); close(f.children[0], null);
  await rejects(pending, 'CHILD_FAILED');
  const other = f.runner('/bin/ps', ps, options()); close(f.children[1], null, 'SIGTERM'); await rejects(other, 'CHILD_FAILED');
});
test('nonzero exit is preserved for inspector refusal and stdout errors never expose raw messages', async () => {
  const f = fixture(), pending = f.runner('/bin/ps', ps, options()); close(f.children[0], 1); assert.equal((await pending).exitCode, 1);
  const failed = f.runner('/bin/ps', ps, options()); f.children[1].stdout.emit('error', new Error('PRIVATE')); close(f.children[1], null);
  await rejects(failed, 'CHILD_FAILED');
});
test('malformed request accessors and forged signals refuse without executing getters or exposing errors', async () => {
  const f = fixture(); let invoked = 0;
  const unsafe = options(); Object.defineProperty(unsafe, 'timeoutMs', { enumerable: true, get() { invoked++; throw new Error('PRIVATE'); } });
  await rejects(f.runner('/bin/ps', ps, unsafe), 'INVALID_REQUEST');
  const env = options(); Object.defineProperty(env.env, 'TZ', { enumerable: true, get() { invoked++; throw new Error('PRIVATE'); } });
  await rejects(f.runner('/bin/ps', ps, env), 'INVALID_REQUEST');
  const args = [...ps]; Object.defineProperty(args, '1', { enumerable: true, get() { invoked++; throw new Error('PRIVATE'); } });
  await rejects(f.runner('/bin/ps', args, options()), 'INVALID_REQUEST');
  await rejects(f.runner('/bin/ps', ps, { ...options(), signal: Object.create(AbortSignal.prototype) }), 'INVALID_REQUEST');
  assert.equal(invoked, 0); assert.equal(f.calls.length, 0);
});
