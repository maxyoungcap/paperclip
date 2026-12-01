// test-budget:allow-standalone-db: Real fixture CLI subprocesses need a disposable DATABASE_URL and isolated cwd/PAPERCLIP_HOME; the route harness exposes only Db, not a connection URL.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { agents, createDb, heartbeatRuns, startEmbeddedPostgresTestDatabase } from '@paperclipai/db';
import { eq } from 'drizzle-orm';
import { describeEmbeddedPostgres } from '../../__tests__/helpers/route-test-harness.js';

// Exercise the actual CLI entrypoints against a fresh disposable database, never the demo.
describeEmbeddedPostgres('org chart synthetic fixture lifecycle', () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sandbox: string;
  let db: ReturnType<typeof createDb>;
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const run = async (script: string, args: string[] = []) => promisify(execFile)(process.execPath, [
    '--import', resolve(root, 'server/node_modules/tsx/dist/loader.mjs'), resolve(root, 'server/scripts', script), ...args,
  ], { cwd: resolve(sandbox, 'server'), env: { ...process.env, DATABASE_URL: database.connectionString,
    PAPERCLIP_ORG_FIXTURE: 'true', PAPERCLIP_HOME: resolve(sandbox, 'home') }, timeout: 60_000 });
  beforeAll(async () => {
    sandbox = await mkdtemp(resolve(tmpdir(), 'paperclip-org-fixture-cli-'));
    await mkdir(resolve(sandbox, 'server'));
    database = await startEmbeddedPostgresTestDatabase('paperclip-org-fixture-lifecycle-');
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });
  it('creates lifecycle-owned synthetic agents and advances capacity without executing providers or losing recorded runs', async () => {
    await run('seed-org-chart.ts');
    const file = resolve(sandbox, 'tmp/org-chart-fixture.json');
    const fixture = JSON.parse(await readFile(file, 'utf8'));
    const roster = await db.select().from(agents).where(eq(agents.companyId, fixture.companyId));
    expect(roster).toHaveLength(12);
    const devon = roster.find(agent => agent.name === 'Devon')!;
    expect(devon).toMatchObject({ status: 'paused', lifecycleState: 'paused', lifecycleHolds: ['Monthly budget limit'] });
    expect(roster.every(agent => agent.lifecycleVersion >= 1)).toBe(true);
    expect(roster.filter(agent => agent.name !== 'Devon').every(agent => agent.lifecycleState === 'ready')).toBe(true);
    expect(roster.every(agent => (agent.runtimeConfig as { heartbeat: { enabled: boolean } }).heartbeat.enabled === false)).toBe(true);
    const before = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId));
    await run('advance-org-chart-fixture.ts');
    const [casey] = await db.select().from(agents).where(eq(agents.id, fixture.agents.Casey));
    expect(casey?.runtimeConfig).toMatchObject({ heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 3 } });
    expect(casey?.lifecycleState).toBe('ready');
    const after = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId));
    expect(after).toHaveLength(before.length + 1);
    for (const recorded of before) expect(after.find(run => run.id === recorded.id)).toEqual(recorded);
    await run('seed-org-chart.ts');
    expect(await db.select().from(agents).where(eq(agents.companyId, fixture.companyId))).toHaveLength(12);
    await run('advance-org-chart-fixture.ts');
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId))).toHaveLength(after.length);
  }, 90_000);
});
