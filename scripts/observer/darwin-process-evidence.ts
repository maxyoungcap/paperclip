import { posix } from 'node:path';

/** Private input only. No executable runner, OS sampling or credential discovery is provided. */
interface FileIdentity { path: string; device: string; inode: string }
interface Expectation {
  pid: number; now: number; receiptLaunchAt: number; approvedAccountingName: string;
  executable: FileIdentity; marker: FileIdentity & { kind: 'cwd' }; log: FileIdentity & { fd: 1 | 2 };
}
export interface DarwinProcessInput extends Expectation { platform: string }
export interface ProcessEvidence {
  pid: number | null; startedAt: number | null; identityMatched: boolean;
  reason: 'MATCHED' | 'INVALID_EXPECTATION' | 'UNSUPPORTED_PLATFORM' | 'RUNNER_REQUIRED' | 'RUNNER_FAILED'
    | 'RUNNER_TIMEOUT' | 'OUTPUT_LIMIT' | 'UNSUPPORTED_OUTPUT' | 'PID_MISMATCH' | 'ACCOUNTING_NAME_MISMATCH'
    | 'START_MISMATCH' | 'PROCESS_CHANGED' | 'AMBIGUOUS_FILE_EVIDENCE' | 'FILE_IDENTITY_MISMATCH';
}
type ParseResult = { verified: true; startedAt?: number } | { verified: false; reason: ProcessEvidence['reason'] };
export interface ProcessRunnerOptions {
  timeoutMs: 1000; maxOutputBytes: 65536; signal: AbortSignal;
  env: Readonly<{ LC_ALL: 'C'; TZ: 'UTC'; PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }>;
}
export type ProcessEvidenceRunner = (executable: '/bin/ps' | '/usr/sbin/lsof', args: readonly string[], options: Readonly<ProcessRunnerOptions>) => Promise<{ exitCode: number; stdout: Uint8Array }>;
const LIMIT = 65536;
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return typeof key === 'string' && descriptor.enumerable === true && Object.hasOwn(descriptor, 'value');
  });
const shape = (value: unknown, fields: string[]): value is Record<string, unknown> => plain(value)
  && Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const validPid = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 2147483647;
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const path = (value: unknown): value is string => typeof value === 'string' && value.length > 1 && value.length <= 2048
  && !/[\x00-\x1f\x7f]/.test(value) && posix.isAbsolute(value) && posix.normalize(value) === value;
const integer = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return null;
  try { return BigInt(value) <= 0xffffffffffffffffn ? BigInt(value).toString() : null; } catch { return null; }
};
function file(value: unknown, extra: string[] = []): value is FileIdentity {
  return shape(value, ['path', 'device', 'inode', ...extra]) && path(value.path) && integer(value.device) !== null && integer(value.inode) !== null;
}
function expectation(raw: unknown, platform = false): Expectation | null {
  if (!shape(raw, ['pid', 'now', 'receiptLaunchAt', 'approvedAccountingName', 'executable', 'marker', 'log', ...(platform ? ['platform'] : [])])
    || !validPid(raw.pid) || !time(raw.now) || !time(raw.receiptLaunchAt) || raw.receiptLaunchAt > raw.now
    || typeof raw.approvedAccountingName !== 'string' || !/^[A-Za-z0-9_. +()-]{1,32}$/.test(raw.approvedAccountingName)
    || raw.approvedAccountingName.trim() !== raw.approvedAccountingName
    || !file(raw.executable) || !file(raw.marker, ['kind']) || (raw.marker as unknown as { kind: unknown }).kind !== 'cwd'
    || !file(raw.log, ['fd']) || ![1, 2].includes((raw.log as unknown as { fd: number }).fd)) return null;
  const f = (v: FileIdentity) => ({ path: v.path, device: v.device, inode: v.inode });
  // Copy primitive expectations before awaiting an injected runner. Caller edits
  // cannot change what a snapshot is checked against midway through collection.
  return { pid: raw.pid, now: raw.now, receiptLaunchAt: raw.receiptLaunchAt, approvedAccountingName: raw.approvedAccountingName,
    executable: f(raw.executable), marker: { ...f(raw.marker), kind: 'cwd' }, log: { ...f(raw.log), fd: (raw.log as unknown as { fd: 1 | 2 }).fd } };
}
function decode(value: unknown): string | null {
  if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > LIMIT) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(value); } catch { return null; }
}
const unverified = (reason: ProcessEvidence['reason']): ParseResult => ({ verified: false, reason });

/** ps fixed fields only: pid,lstart,ucomm with caller runner LC_ALL=C,TZ=UTC.
 * ucomm is an exact approved accounting label, NOT argv or an executable proof.
 * Executable proof additionally requires the lsof txt path/device/inode below.
 */
export function parseDarwinPs(data: unknown, raw: unknown): ParseResult {
  const e = expectation(raw), text = decode(data);
  if (!e) return unverified('INVALID_EXPECTATION');
  if (text === null) return unverified('UNSUPPORTED_OUTPUT');
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  const m = /^ *([1-9][0-9]{0,9}) +(Sun|Mon|Tue|Wed|Thu|Fri|Sat) +(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([0-9]{1,2}) +([0-9]{2}):([0-9]{2}):([0-9]{2}) +([0-9]{4}) +([^\r\n]+?) *$/.exec(line);
  if (!m) return unverified('UNSUPPORTED_OUTPUT');
  if (Number(m[1]) !== e.pid) return unverified('PID_MISMATCH');
  if (m[9] !== e.approvedAccountingName) return unverified('ACCOUNTING_NAME_MISMATCH');
  const month = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(m[3]);
  const year = Number(m[8]), day = Number(m[4]), hour = Number(m[5]), minute = Number(m[6]), second = Number(m[7]);
  const startedAt = Date.UTC(year, month, day, hour, minute, second), date = new Date(startedAt);
  if (year < 1970 || !time(startedAt) || startedAt > e.now || date.getUTCFullYear() !== year || date.getUTCMonth() !== month
    || date.getUTCDate() !== day || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
    || ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][date.getUTCDay()] !== m[2]) return unverified('UNSUPPORTED_OUTPUT');
  return { verified: true, startedAt };
}

/** lsof -F0pftDin, one selected PID. No command-name or argv field is requested.
 * The only supported marker is a preapproved cwd identity, never an argv token.
 */
export function parseDarwinLsof(data: unknown, raw: unknown): ParseResult {
  const e = expectation(raw), text = decode(data);
  if (!e) return unverified('INVALID_EXPECTATION');
  if (text === null || !(text.endsWith('\0') || text.endsWith('\0\n'))) return unverified('UNSUPPORTED_OUTPUT');
  const files: Map<string, string>[] = []; let current: Map<string, string> | null = null, processSeen = false;
  for (let token of text.split('\0')) {
    if (token === '' || token === '\n') continue;
    if (token.startsWith('\n')) token = token.slice(1);
    if (!token || /[\r\n]/.test(token)) return unverified('UNSUPPORTED_OUTPUT');
    const tag = token[0], value = token.slice(1);
    if (tag === 'p') {
      if (processSeen || current) return unverified('AMBIGUOUS_FILE_EVIDENCE');
      if (value !== String(e.pid)) return unverified('PID_MISMATCH');
      processSeen = true; continue;
    }
    if (!processSeen) return unverified('UNSUPPORTED_OUTPUT');
    if (tag === 'f') {
      if (files.length >= 128 || !['txt', 'cwd', '1', '2'].includes(value)) return unverified('UNSUPPORTED_OUTPUT');
      current = new Map([['f', value]]); files.push(current); continue;
    }
    if (!current || !['t', 'D', 'i', 'n'].includes(tag) || current.has(tag)) return unverified('UNSUPPORTED_OUTPUT');
    current.set(tag, value);
  }
  if (!processSeen) return unverified('UNSUPPORTED_OUTPUT');
  const matches = (record: Map<string, string>, approved: FileIdentity, type: string) => {
    const device = record.get('D');
    if (!device || !/^0x[0-9a-fA-F]{1,16}$/.test(device)) return false;
    return record.get('t') === type && record.get('n') === approved.path && BigInt(device).toString() === approved.device
      && integer(record.get('i')) === approved.inode;
  };
  const executable = files.filter(record => record.get('f') === 'txt' && matches(record, e.executable, 'REG'));
  const cwd = files.filter(record => record.get('f') === 'cwd'), log = files.filter(record => record.get('f') === String(e.log.fd));
  if (executable.length > 1 || cwd.length > 1 || log.length > 1) return unverified('AMBIGUOUS_FILE_EVIDENCE');
  if (executable.length !== 1 || cwd.length !== 1 || log.length !== 1 || !matches(cwd[0], e.marker, 'DIR') || !matches(log[0], e.log, 'REG')) return unverified('FILE_IDENTITY_MISMATCH');
  return { verified: true };
}

type ReadResult = { ok: true; data: Uint8Array } | { ok: false; reason: ProcessEvidence['reason'] };
async function run(runner: ProcessEvidenceRunner, executable: '/bin/ps' | '/usr/sbin/lsof', args: string[]): Promise<ReadResult> {
  const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => runner(executable, Object.freeze(args), Object.freeze({ timeoutMs: 1000 as const,
        maxOutputBytes: 65536 as const, env: Object.freeze({ LC_ALL: 'C' as const, TZ: 'UTC' as const, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' as const }), signal: controller.signal })))
        .then((result): ReadResult => {
          if (!shape(result, ['exitCode', 'stdout']) || result.exitCode !== 0 || !(result.stdout instanceof Uint8Array)) return { ok: false, reason: 'RUNNER_FAILED' };
          if (result.stdout.byteLength > LIMIT) return { ok: false, reason: 'OUTPUT_LIMIT' };
          return { ok: true, data: result.stdout };
        }, (): ReadResult => ({ ok: false, reason: 'RUNNER_FAILED' })),
      new Promise<ReadResult>(resolve => { timer = setTimeout(() => { controller.abort(); resolve({ ok: false, reason: 'RUNNER_TIMEOUT' }); }, 1000); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** No default runner. Never authorizes actions, proves work, or observes models/usage.
 * Snapshot is non-atomic; ps before/after detects changed launch, not continuous ownership.
 * Later reviewed runner must honor AbortSignal, timeout, output cap, fixed env and no shell.
 */
export async function inspectDarwinProcess(raw: unknown, runner?: ProcessEvidenceRunner): Promise<ProcessEvidence> {
  const e = expectation(raw, true);
  const output = (reason: ProcessEvidence['reason'], startedAt: number | null = null): ProcessEvidence => ({ pid: e?.pid ?? null, startedAt, identityMatched: reason === 'MATCHED', reason });
  if (!e) return output('INVALID_EXPECTATION');
  if ((raw as DarwinProcessInput).platform !== 'darwin') return output('UNSUPPORTED_PLATFORM');
  if (typeof runner !== 'function') return output('RUNNER_REQUIRED');
  const args = ['-p', String(e.pid), '-o', 'pid=,lstart=,ucomm='];
  const before = await run(runner, '/bin/ps', args);
  if (!before.ok) return output(before.reason);
  const first = parseDarwinPs(before.data, e);
  if (!first.verified) return output(first.reason);
  if (Math.abs(first.startedAt! - e.receiptLaunchAt) > 2000) return output('START_MISMATCH', first.startedAt!);
  const descriptors = await run(runner, '/usr/sbin/lsof', ['-nP', '-b', '-a', '-p', String(e.pid), '-d', 'txt,cwd,1,2', '-F0pftDin']);
  if (!descriptors.ok) return output(descriptors.reason, first.startedAt!);
  const files = parseDarwinLsof(descriptors.data, e);
  if (!files.verified) return output(files.reason, first.startedAt!);
  const after = await run(runner, '/bin/ps', [...args]);
  if (!after.ok) return output(after.reason, first.startedAt!);
  const last = parseDarwinPs(after.data, e);
  if (!last.verified || last.startedAt !== first.startedAt) return output('PROCESS_CHANGED', first.startedAt!);
  return output('MATCHED', first.startedAt!);
}
