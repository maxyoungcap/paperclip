import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, chmodSync, unlinkSync, realpathSync, rmdirSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../middleware/index.js';
import { externalObserverRoutes } from '../../routes/external-observers.js';
import { capacityEvidenceService, readCapacityEvidenceBindings, type CapacityEvidenceBinding, type CapacityEvidenceSourceProof } from './capacity-evidence.js';
import { readPrivateFile } from './capacity-evidence-io.js';
import type { AgentCapacityEvidence } from '@paperclipai/shared';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';
const EPOCH = '33333333-3333-4333-8333-333333333333';
const FOREIGN = '44444444-4444-4444-8444-444444444444';
const NOW = 1_800_000_000_000;

function evidence(now = NOW, matched = 2): AgentCapacityEvidence {
  return {
    schemaVersion: 1, companyId: COMPANY, sourceId: SOURCE, collectorEpoch: EPOCH,
    sampledAt: now, expiresAt: now + 45_000, scope: 'partial_manager_capture',
    coverage: { complete: false, managerReceipts: 4, managersMatched: matched, managersUnverified: 4 - matched, workersSampled: 0, workerTotal: null },
    counts: { managerLowerBound: matched },
    verifiedSourceActivity: null, verifiedSourceActivityReason: 'task_evidence_not_captured',
    availableCapacity: null, availableCapacityReason: 'incomplete_census',
    allowance: { state: 'unknown', reason: 'no_authorized_passive_observation' },
    nativeOccupied: null, nativeReason: 'no_native_witness',
    provenance: { captureSchemaVersion: 1, sourceVersion: 'capacity-evidence/1', coverageReason: 'PARTIAL_MANAGER_CENSUS_NO_ARGV_OR_TASK_ACTIVITY_ATTESTATION' },
    holds: { pausedTaskIds: ['9149', '9151'], closedScope: false },
  };
}

// Private fixture root inside this worktree: /tmp and /var are world-writable
// ancestors and the strict reader correctly refuses files below them.
mkdirSync(join(process.cwd(), '.capacity-test-fixtures'), { mode: 0o700, recursive: true });
const FIXTURE_BASE = realpathSync(join(process.cwd(), '.capacity-test-fixtures'));
let dir: string, file: string;
function privateDir() {
  dir = realpathSync(mkdtempSync(join(FIXTURE_BASE, 'ulc2-cap-')));
  chmodSync(dir, 0o700);
  file = join(dir, 'snapshot.json');
  return file;
}
function writeSnapshot(value: unknown, mode = 0o600) {
  writeFileSync(file, JSON.stringify(value), { mode });
}
afterEach(() => {
  try { unlinkSync(file); } catch { /* ignore */ }
  // The hardlink/symlink negatives leave helper entries inside the owned dir.
  for (const extra of ['linked.json', 'real.json']) { try { unlinkSync(join(dir, extra)); } catch { /* ignore */ } }
  try { rmdirSync(dir); } catch { /* ignore */ }
});
afterAll(() => { try { rmdirSync(FIXTURE_BASE); } catch { /* ignore */ } });

const proof: CapacityEvidenceSourceProof = { id: SOURCE, companyId: COMPANY, collectorEpoch: EPOCH };
function binding(path = file): CapacityEvidenceBinding { return { companyId: COMPANY, sourceId: SOURCE, collectorEpoch: EPOCH, snapshotPath: path }; }
function service(overrides: { proof?: CapacityEvidenceSourceProof | null; bindings?: CapacityEvidenceBinding[]; now?: () => number } = {}) {
  const ioSpy = vi.fn(readPrivateFile);
  const svc = capacityEvidenceService({
    lookupSource: async () => overrides.proof === undefined ? proof : overrides.proof,
    bindings: 'bindings' in overrides ? overrides.bindings! : [binding()],
    now: overrides.now ?? (() => NOW + 1000), io: { read: ioSpy },
  });
  return { svc, ioSpy };
}

describe('capacity evidence service (pure, controlled private FS)', () => {
  beforeEach(privateDir);
  it('renders a partial manager lower bound with honest unknowns and never invents workers', async () => {
    writeSnapshot(evidence());
    const { svc } = service();
    const result = await svc.read(COMPANY, SOURCE);
    expect(result).toMatchObject({ origin: 'local_capacity_evidence', state: 'available', reason: null,
      companyId: COMPANY, sourceId: SOURCE, collectorEpoch: EPOCH });
    expect(result.evidence).toMatchObject({ scope: 'partial_manager_capture',
      coverage: { complete: false, managerReceipts: 4, managersMatched: 2, managersUnverified: 2, workersSampled: 0, workerTotal: null },
      counts: { managerLowerBound: 2 }, verifiedSourceActivity: null, availableCapacity: null,
      allowance: { state: 'unknown' } });
    const raw = JSON.stringify(result);
    for (const forbidden of ['444', 'registry', 'SHA256', 'account2', '/Users/', 'argv', 'sessionId', 'pid']) expect(raw).not.toContain(forbidden);
    expect(result.readAt).toBe(NOW + 1000);
  });
  it('refuses duplicate decoded JSON keys at root and nested object levels', async () => {
    const raws = [
      JSON.stringify(evidence()).replace('"schemaVersion":1', '"schemaVersion":0,"schema\\u0056ersion":1'),
      JSON.stringify(evidence()).replace('"managerLowerBound":2', '"managerLowerBound":0,"managerLower\\u0042ound":2'),
    ];
    for (const raw of raws) {
      // Both snapshots would be structurally valid after JSON last-key wins.
      expect(JSON.parse(raw).counts.managerLowerBound).toBe(2);
      writeFileSync(file,raw,{mode:0o600});
      expect(await service().svc.read(COMPANY,SOURCE)).toMatchObject({state:'withheld',reason:'snapshot_invalid',evidence:null});
    }
  });
  it('accepts valid decoded keys and JSON whitespace but rejects malformed lexical structure', async () => {
    const good=JSON.stringify(evidence(),null,'\t').replace('"schemaVersion"','"schema\\u0056ersion"');
    writeFileSync(file,good,{mode:0o600});
    expect(await service().svc.read(COMPANY,SOURCE)).toMatchObject({state:'available',evidence:{counts:{managerLowerBound:2}}});
    const compact=JSON.stringify(evidence());
    const malformed=[
      compact.replace('"schemaVersion":1,','"schemaVersion":1 '),
      compact.replace('["9149","9151"]','["9149","9151",]'),
      compact.replace('"schemaVersion":1','"schemaVersion":01'),
      compact.replace('"schemaVersion":1','schemaVersion:1'),
      compact.slice(0,-1),compact+' true',
    ];
    for (const raw of malformed) {
      writeFileSync(file,raw,{mode:0o600});
      expect(await service().svc.read(COMPANY,SOURCE)).toMatchObject({state:'withheld',reason:'snapshot_invalid',evidence:null});
    }
  });
  it('keeps native occupancy numeric only while the original witness is fresh and nulls it at expiry without touching the file', async () => {
    const value = evidence(); value.nativeOccupied = { occupied: 3, expiresAt: NOW + 20_000 }; value.nativeReason = 'qualified_root_tool_witness';
    writeSnapshot(value);
    const fresh = service({ now: () => NOW + 10_000 });
    expect((await fresh.svc.read(COMPANY, SOURCE)).evidence).toMatchObject({ nativeOccupied: { occupied: 3 }, nativeReason: 'qualified_root_tool_witness' });
    const stale = service({ now: () => NOW + 21_000 });
    expect((await stale.svc.read(COMPANY, SOURCE)).evidence).toMatchObject({ nativeOccupied: null, nativeReason: 'stale_native_witness' });
    const after = JSON.parse(readPrivateFile(file, 64 * 1024).toString());
    expect(after.nativeOccupied).toEqual({ occupied: 3, expiresAt: NOW + 20_000 });
    expect(after.nativeReason).toBe('qualified_root_tool_witness');
  });
  it('withholds typed unknown for disabled, missing, stale, invalid and mismatched bindings without counts or path leaks', async () => {
    const disabled = service({ bindings: [] });
    expect(await disabled.svc.read(COMPANY, SOURCE)).toMatchObject({ state: 'withheld', reason: 'snapshot_disabled', evidence: null });
    const missing = service({ bindings: [binding(join(dir, 'absent.json'))] });
    expect(await missing.svc.read(COMPANY, SOURCE)).toMatchObject({ state: 'withheld', reason: 'snapshot_missing', evidence: null });
    writeSnapshot(evidence());
    const stale = service({ now: () => NOW + 46_000 });
    expect(await stale.svc.read(COMPANY, SOURCE)).toMatchObject({ state: 'withheld', reason: 'snapshot_stale', evidence: null });
    writeFileSync(file, '{"schemaVersion":1,"sampledAt":1,"sampledAt":2}', { mode: 0o600 });
    expect((await service().svc.read(COMPANY, SOURCE))).toMatchObject({ state: 'withheld', reason: 'snapshot_invalid' });
    writeFileSync(file, '{"schemaVersion":1,"secretKey":"key","path":"/tmp/x"}', { mode: 0o600 });
    expect((await service().svc.read(COMPANY, SOURCE))).toMatchObject({ state: 'withheld', reason: 'snapshot_invalid' });
    writeSnapshot(evidence());
    const wrongEpoch = service({ bindings: [{ ...binding(), collectorEpoch: FOREIGN }] });
    expect(await wrongEpoch.svc.read(COMPANY, SOURCE)).toMatchObject({ state: 'withheld', reason: 'binding_mismatch', evidence: null });
    const foreign = evidence(); foreign.companyId = FOREIGN;
    writeSnapshot(foreign);
    expect((await service().svc.read(COMPANY, SOURCE))).toMatchObject({ state: 'withheld', reason: 'binding_mismatch' });
    const future = evidence(NOW + 60_000);
    writeSnapshot(future);
    expect((await service().svc.read(COMPANY, SOURCE))).toMatchObject({ state: 'withheld', reason: 'snapshot_invalid' });
    for (const result of [await disabled.svc.read(COMPANY, SOURCE), await missing.svc.read(COMPANY, SOURCE)]) {
      expect(result).not.toHaveProperty('snapshotPath');
      expect(JSON.stringify(result)).not.toContain(dir);
    }
  });
  it('rejects unsafe files: symlink, hardlink, FIFO, oversized, wrong mode, wrong dir mode', async () => {
    // Genuine owned FIFO fixture: the fixed platform helper (absolute path, never
    // PATH-resolved) is invoked inside the private fixture tree. The fixture is
    // verified with lstat.isFIFO BEFORE the reader runs, so this case can never
    // pass for the wrong reason by silently substituting a regular file.
    const fifoPath = () => {
      execFileSync('/usr/bin/mkfifo', [file], { stdio: 'ignore' });
      if (!lstatSync(file).isFIFO()) throw new Error('fixed mkfifo helper did not produce a FIFO on this platform');
    };
    const cases: Array<[string, () => void]> = [
      ['symlink', () => symlinkSync(join(dir, 'real.json'), file)],
      ['hardlink', () => { writeSnapshot(evidence()); linkSync(file, join(dir, 'linked.json')); }],
      ['fifo', fifoPath],
      ['oversized', () => writeFileSync(file, ' '.repeat(65 * 1024), { mode: 0o600 })],
      ['mode 644', () => { writeSnapshot(evidence()); chmodSync(file, 0o644); }],
      ['dir 755', () => chmodSync(dir, 0o755)],
    ];
    for (const [name, setup] of cases) {
      try { unlinkSync(file); } catch { /* ignore */ }
      chmodSync(dir, 0o700);
      setup();
      const { svc } = service();
      const result = await svc.read(COMPANY, SOURCE);
      expect(result, name).toMatchObject({ state: 'withheld', evidence: null });
    }
  });
  it('proves exact company/source/epoch BEFORE any file IO and never leaks existence', async () => {
    writeSnapshot(evidence());
    const { svc, ioSpy } = service({ proof: null });
    await expect(svc.read(COMPANY, SOURCE)).rejects.toMatchObject({ status: 404 });
    expect(ioSpy).not.toHaveBeenCalled();
  });
});

describe('capacity evidence operator bindings', () => {
  it('parses absent/strict operator config and refuses malformed config loudly', () => {
    expect(readCapacityEvidenceBindings({})).toEqual([]);
    expect(readCapacityEvidenceBindings({ PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS: '[]' })).toEqual([]);
    const good = [{ companyId: COMPANY, sourceId: SOURCE, collectorEpoch: EPOCH, snapshotPath: '/private/x.json' }];
    expect(readCapacityEvidenceBindings({ PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS: JSON.stringify(good) })).toEqual(good);
    for (const raw of ['{bad', '[{"companyId":"x"}]', JSON.stringify([{ ...good[0], extra: 1 }]), JSON.stringify([{ ...good[0], sourceId: 'nope' }]),
      JSON.stringify(Array.from({ length: 21 }, () => good[0]))]) {
      expect(() => readCapacityEvidenceBindings({ PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS: raw })).toThrow();
    }
  });
});

describe('capacity evidence route authorization (stub service, no DB, no IO)', () => {
  const calls = vi.fn();
  const stubResponse = { origin: 'local_capacity_evidence', companyId: COMPANY, sourceId: SOURCE, collectorEpoch: EPOCH,
    state: 'withheld', reason: 'snapshot_disabled', evidence: null, readAt: NOW } as const;

  // Direct in-memory dispatch through the ACTUAL registered Express Router with
  // controlled req/res/next objects. No http.Server, .listen, socket, fetch or
  // real HTTP: Express Router.handle processes the same layer stack the
  // listener would, and terminal errors go through the real errorHandler.
  interface FakeRes {
    statusCode: number; body: unknown; headers: Record<string, string>;
    headersSent: boolean; destroyed: boolean; writableFinished: boolean; locals: Record<string, unknown>;
    onDone: (() => void) | null;
    set(name: string, value: string): FakeRes; setHeader(name: string, value: string): void;
    getHeader(name: string): string | undefined; status(code: number): FakeRes; json(body: unknown): FakeRes; end(): FakeRes;
  }
  function fakeRes(onDone: () => void): FakeRes {
    const res: FakeRes = {
      statusCode: 200, body: undefined, headers: {}, headersSent: false, destroyed: false, writableFinished: false, locals: {},
      onDone,
      set(name, value) { res.headers[name.toLowerCase()] = value; return res; },
      setHeader(name, value) { res.headers[name.toLowerCase()] = value; },
      getHeader(name) { return res.headers[name.toLowerCase()]; },
      status(code) { res.statusCode = code; return res; },
      json(body) { res.body = body; res.headersSent = true; res.onDone?.(); return res; },
      end() { res.headersSent = true; res.onDone?.(); return res; },
    };
    return res;
  }
  function dispatch(actor: unknown, url: string): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
    const router = externalObserverRoutes({} as never, { capacityEvidence: { read: (...args: unknown[]) => { calls(...args); return Promise.resolve(stubResponse as never); } } });
    // Router.handle is the same entry the HTTP listener uses, but the express
    // typings only expose the middleware-shaped interface, so dispatch through
    // a narrow local contract instead of an any-cast.
    const handle = (router as unknown as { handle(req: unknown, res: unknown, callback: (error?: unknown) => void): void }).handle.bind(router) as (req: unknown, res: unknown, callback: (error?: unknown) => void) => void;
    const req = {
      method: 'GET', url, originalUrl: url, headers: {}, query: {}, params: {}, body: undefined,
      actor: actor as never, app: { locals: {} },
    } as never;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (res: FakeRes) => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode, body: res.body, headers: res.headers });
      };
      const res = fakeRes(() => finish(res));
      // A handler that ends the response never re-enters the router's final
      // callback; that callback only fires on next()/next(err). Terminal errors
      // go through the real errorHandler; no-match falls back to a plain 404.
      handle(req, res as never, (error: unknown) => {
        try {
          if (error !== undefined && error !== null) errorHandler(error, req as never, res as never, () => {});
          if (!res.headersSent) res.status(404).json({ error: 'Not found' });
          finish(res);
        } catch (handlerError) { if (!settled) { settled = true; reject(handlerError); } }
      });
    });
  }

  const path = `/companies/${COMPANY}/org-observers/${SOURCE}/capacity-evidence`;
  beforeEach(() => calls.mockClear());
  it('401/403 are raised before any snapshot IO and never carry counts', async () => {
    const denied: Array<[string, unknown, number]> = [
      ['anonymous', { type: 'none' }, 401],
      ['agent actor', { type: 'agent', companyId: COMPANY, agentId: SOURCE, source: 'agent_key' }, 403],
      ['unknown actor shape', { type: 'unknown_actor' }, 403],
      ['session board false admin flag', { type: 'board', source: 'session', userId: 'u', isInstanceAdmin: false, companyIds: [COMPANY] }, 403],
      ['session board key false admin flag', { type: 'board', source: 'board_key', userId: 'u', isInstanceAdmin: false, companyIds: [COMPANY] }, 403],
      ['cross company session admin', { type: 'board', source: 'session', userId: 'u', isInstanceAdmin: true, companyIds: [FOREIGN] }, 403],
      ['session admin empty companyIds', { type: 'board', source: 'session', userId: 'u', isInstanceAdmin: true, companyIds: [] }, 403],
      ['scoped board key', { type: 'board', source: 'board_key', userId: 'u', isInstanceAdmin: true, keyCompanyId: FOREIGN, companyIds: [FOREIGN] }, 403],
    ];
    for (const [name, actor, status] of denied) {
      const response = await dispatch(actor, path);
      expect(response.status, name).toBe(status);
      expect(calls, name).not.toHaveBeenCalled();
      expect(JSON.stringify(response.body), name).not.toMatch(/managerLowerBound|managersMatched|nativeOccupied/);
    }
  });
  it('server-asserted board authority reads typed unknown and gets no-store caching', async () => {
    // The exact existing observer audience/predicate: assertInstanceAdmin accepts a
    // board actor with server-asserted source 'local_implicit' OR
    // isInstanceAdmin === true, and the existing company access stays mandatory.
    // A legitimate local operator is never rejected by a flag-only predicate:
    // the actual local_implicit shape passes even when the DB-derived admin flag
    // is false and companyIds is empty, exactly as the existing helper permits.
    const allowed: Array<[string, unknown]> = [
      ['session instance admin', { type: 'board', source: 'session', userId: 'u', isInstanceAdmin: true, companyIds: [COMPANY] }],
      ['local implicit operator, DB admin flag false, no companyIds', { type: 'board', source: 'local_implicit', userId: 'u', isInstanceAdmin: false }],
      ['local implicit operator, admin flag absent', { type: 'board', source: 'local_implicit', userId: 'u' }],
    ];
    for (const [name, actor] of allowed) {
      const response = await dispatch(actor, path);
      expect(response.status, name).toBe(200);
      expect(response.body, name).toEqual(stubResponse);
      expect(response.headers['cache-control'], name).toBe('no-store');
    }
    expect(calls).toHaveBeenCalledWith(COMPANY, SOURCE);
  });
});
