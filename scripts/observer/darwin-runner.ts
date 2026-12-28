import type { ChildProcess } from 'node:child_process';
import type { ProcessEvidenceRunner } from './darwin-process-evidence.ts';

/** Explicitly injected by a later reviewed caller. Importing this module cannot spawn. */
export type DarwinSpawn = (program: '/bin/ps' | '/usr/sbin/lsof', args: string[], options: {
  shell: false; stdio: ['ignore', 'pipe', 'ignore'];
  env: { LC_ALL: 'C'; TZ: 'UTC'; PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
}) => ChildProcess;
type Failure = 'INVALID_REQUEST' | 'ABORTED' | 'SPAWN_FAILED' | 'CHILD_FAILED' | 'OUTPUT_LIMIT' | 'CLEANUP_UNCONFIRMED';
const failure = (code: Failure) => Object.assign(new Error(code), { code });
const env = () => ({ LC_ALL: 'C' as const, TZ: 'UTC' as const, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' as const });
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
function record(value: unknown, fields: string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).length !== fields.length) return null;
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    out[key] = descriptor.value;
  }
  return out;
}
function valid(program: unknown, args: unknown, options: unknown): { args: string[]; signal: AbortSignal } | null {
  // Read own data descriptors, not caller getters. Reflection/proxies are trusted
  // in-process inputs; thrown reflection failures still become controlled refusal.
  try {
    if ((program !== '/bin/ps' && program !== '/usr/sbin/lsof') || !Array.isArray(args)
      || args.length !== (program === '/bin/ps' ? 4 : 8) || Object.getPrototypeOf(args) !== Array.prototype
      || Reflect.ownKeys(args).length !== args.length + 1) return null;
    const copied: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(args, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return null;
      copied.push(descriptor.value);
    }
    const value = record(options, ['timeoutMs', 'maxOutputBytes', 'signal', 'env']);
    if (!value || value.timeoutMs !== 1000 || value.maxOutputBytes !== 65536
      || !(value.signal instanceof AbortSignal)) return null;
    aborted.call(value.signal); // Native brand check: instanceof alone permits forged prototypes.
    const environment = record(value.env, ['LC_ALL', 'TZ', 'PATH']);
    if (!environment || environment.LC_ALL !== 'C' || environment.TZ !== 'UTC'
      || environment.PATH !== '/usr/bin:/bin:/usr/sbin:/sbin') return null;
    const pid = program === '/bin/ps' ? copied[1] : program === '/usr/sbin/lsof' ? copied[4] : undefined;
    if (typeof pid !== 'string' || !/^[1-9][0-9]{0,9}$/.test(pid) || Number(pid) < 2 || Number(pid) > 2147483647) return null;
    const expected = program === '/bin/ps' ? ['-p', pid, '-o', 'pid=,lstart=,ucomm=']
      : ['-nP', '-b', '-a', '-p', pid, '-d', 'txt,cwd,1,2', '-F0pftDin'];
    return copied.length === expected.length && copied.every((part, index) => part === expected[index])
      ? { args: copied, signal: value.signal } : null;
  } catch { return null; }
}

/** No default spawn, retries, process-group signals, inherited environment or shell.
 * stderr/stdin are OS-discarded. Only a close event confirms child completion.
 * A failed child that will not close by the fixed deadline is reported unconfirmed;
 * Node owns eventual OS reaping. This adapter cannot guarantee a kernel will reap.
 */
export function createDarwinRunner(spawn: DarwinSpawn): ProcessEvidenceRunner {
  return async (program, args, options) => {
    const request = valid(program, args, options);
    if (!request) throw failure('INVALID_REQUEST');
    const { signal } = request;
    if (aborted.call(signal)) throw failure('ABORTED');
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      let settled = false, killed = false, reason: Failure | null = null, size = 0;
      let chunks: Buffer[] = [];
      const clean = () => {
        clearTimeout(timer); EventTarget.prototype.removeEventListener.call(signal, 'abort', abort);
        child?.removeListener('error', error); child?.removeListener('close', close);
        child?.stdout?.removeListener('data', data); child?.stdout?.removeListener('error', error);
      };
      const finish = (code?: number) => {
        if (settled) return;
        settled = true; clean();
        if (reason) { chunks = []; reject(failure(reason)); }
        else resolve({ exitCode: code!, stdout: Buffer.concat(chunks, size) });
      };
      const stop = (why: Failure) => {
        if (settled) return;
        reason ??= why; chunks = []; size = 0;
        if (!killed && child) {
          killed = true;
          // The child handle is the only signal target. Never signal the requested PID.
          try { child.kill('SIGKILL'); } catch { /* Deadline will report unconfirmed cleanup. */ }
          child.stdout?.destroy();
        }
      };
      const abort = () => stop('ABORTED');
      const error = () => stop('CHILD_FAILED');
      const data = (chunk: unknown) => {
        if (settled || reason) return;
        if (!(chunk instanceof Uint8Array)) { stop('CHILD_FAILED'); return; }
        if (chunk.byteLength > 65536 - size) { stop('OUTPUT_LIMIT'); return; }
        // Copy: retained memory cannot grow with an oversized shared backing buffer.
        chunks.push(Buffer.from(chunk)); size += chunk.byteLength;
      };
      const close = (code: number | null, terminated: NodeJS.Signals | null) => {
        if (settled) return;
        if (!Number.isInteger(code) || code === null || code < 0 || terminated) reason ??= 'CHILD_FAILED';
        finish(code ?? undefined);
      };
      const timer = setTimeout(() => {
        stop('CLEANUP_UNCONFIRMED');
        if (!settled) { reason = 'CLEANUP_UNCONFIRMED'; finish(); }
      }, 1000);
      try {
        child = spawn(program, request.args, { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: env() });
      } catch { reason = 'SPAWN_FAILED'; finish(); return; }
      child.on('error', error); child.on('close', close);
      child.stdout?.on('data', data); child.stdout?.on('error', error);
      EventTarget.prototype.addEventListener.call(signal, 'abort', abort, { once: true });
      if (!child.stdout) stop('CHILD_FAILED');
      // Close the check/listen race if the caller aborts synchronously inside spawn.
      if (aborted.call(signal)) abort();
    });
  };
}
