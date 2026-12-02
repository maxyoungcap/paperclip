import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, realpathSync, type Stats } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export interface PrivateFileRefusal { kind: 'private_file_refusal'; code: 'missing' | 'unsafe' | 'changed' }
export interface PrivateFileIo { read: (filePath: string, cap: number) => Buffer }

function refusal(code: PrivateFileRefusal['code']): PrivateFileRefusal & Error {
  const error = new Error(`private file ${code}`) as PrivateFileRefusal & Error;
  error.kind = 'private_file_refusal'; error.code = code;
  return error;
}

function same(a: Stats, b: Stats): boolean {
  // mtimeNs is a runtime fs.Stats property (nanosecond precision); the bundled
  // @types/node declaration only exposes mtimeMs, so read it via a narrow
  // structural type with a safe fallback for platforms that lack it.
  const nanos = (s: Stats) => (s as Stats & { mtimeNs?: bigint }).mtimeNs ?? s.mtimeMs;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && nanos(a) === nanos(b);
}

/** Owned, non-symlink, non-world-writable ancestor chain; parent exactly 700. */
function checkAncestors(dir: string, uid: number): void {
  const parts = dir.split(path.sep).filter(Boolean);
  let current: string = path.sep;
  for (const part of parts) {
    current = path.join(current, part);
    let s: Stats;
    try { s = lstatSync(current); } catch { throw refusal('missing'); }
    if (s.isSymbolicLink() || !s.isDirectory()) throw refusal('unsafe');
    if (s.uid !== uid && s.uid !== 0) throw refusal('unsafe');
    if ((s.mode & 0o022) !== 0) throw refusal('unsafe');
  }
}

/**
 * Strict private file read: absolute canonical path, owned 700 parent dir,
 * regular single-link 600 file, no symlink, capped, pre/post identity checks.
 * Throws a typed refusal; never leaks raw paths or OS error details upward.
 */
export function readPrivateFile(filePath: string, cap: number): Buffer {
  if (!path.isAbsolute(filePath) || path.resolve(filePath) !== filePath || filePath.includes('..')) throw refusal('unsafe');
  const uid = process.getuid?.() ?? 0;
  const dir = path.dirname(filePath);
  let parent: Stats, realDir: string;
  try { parent = lstatSync(dir); realDir = realpathSync(dir); } catch { throw refusal('missing'); }
  // The operator path must be canonical: no symlink anywhere in the parent path.
  if (realDir !== dir) throw refusal('unsafe');
  if (parent.isSymbolicLink() || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) throw refusal('unsafe');
  checkAncestors(dir, uid);
  let s: Stats;
  try { s = lstatSync(filePath); } catch { throw refusal('missing'); }
  if (s.isSymbolicLink() || !s.isFile() || s.uid !== uid || s.nlink !== 1 || (s.mode & 0o777) !== 0o600 || s.size > cap) throw refusal('unsafe');
  let fd: number;
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw refusal('unsafe'); }
  try {
    const before = fstatSync(fd);
    if (!same(before, s)) throw refusal('changed');
    const buffer = Buffer.alloc(Math.min(before.size, cap + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const after = fstatSync(fd);
    const current = lstatSync(filePath);
    checkAncestors(dir, uid);
    if (!same(after, before) || !same(current, before) || offset > cap) throw refusal('changed');
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}
