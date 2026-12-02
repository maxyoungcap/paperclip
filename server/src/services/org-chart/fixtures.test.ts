// test-budget:allow-standalone-db: Real fixture CLI subprocesses need a disposable DATABASE_URL and isolated cwd/PAPERCLIP_HOME; the route harness exposes only Db, not a connection URL.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { activityLog, agents, createDb, heartbeatRuns, issues, startEmbeddedPostgresTestDatabase, taskReviewDecisions, type Db } from '@paperclipai/db';
import { eq } from 'drizzle-orm';
import { describeEmbeddedPostgres } from '../../__tests__/helpers/route-test-harness.js';
import type { createAgentLifecycle, configureAgentLifecycle } from '../../modules/agent-lifecycle/index.js';

// CLI source lives outside server/src and is intentionally not part of its
// TypeScript emit tree. Load the actual standalone script at runtime, as the
// existing native-runtime tests do for source helpers outside this rootDir.
const { createOrgFixtureLifecycle } = await import(new URL('../../../scripts/seed-org-chart.ts', import.meta.url).href) as {
  createOrgFixtureLifecycle: (db: Db) => {
    commands: ReturnType<typeof createAgentLifecycle>;
    settle: ReturnType<typeof configureAgentLifecycle>['process'];
    close: ReturnType<typeof configureAgentLifecycle>['stop'];
  };
};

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
    const devon = roster.find(agent => agent.id === fixture.agents.Devon)!;
    expect(devon).toMatchObject({ status: 'paused', lifecycleState: 'paused', lifecycleHolds: ['Monthly budget limit'] });
    expect(roster.every(agent => agent.lifecycleVersion >= 1)).toBe(true);
    expect(roster.filter(agent => agent.id !== fixture.agents.Devon).every(agent => agent.lifecycleState === 'ready')).toBe(true);
    expect(Object.fromEntries(['Maya', 'Alex', 'Sam', 'Devon', 'Casey'].map(key => [key, roster.find(agent => agent.id === fixture.agents[key])?.name])))
      .toEqual({ Maya: 'Mary the Manager', Alex: 'Andy the Architect', Sam: 'Rita the Reviewer', Devon: 'Olivia the Operations Manager', Casey: 'Cody the Coder' });
    expect(new Set(roster.map(agent => agent.name)).size).toBe(12);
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

  it('renames an explicitly identified legacy fixture through lifecycle commands without changing ownership or any recorded work, and is idempotent', async () => {
    await run('seed-org-chart.ts');
    const file = resolve(sandbox, 'tmp/org-chart-fixture.json');
    const originalFile = await readFile(file, 'utf8');
    const fixture = JSON.parse(originalFile);
    const lifecycle = createOrgFixtureLifecycle(db);
    try {
      for (const [key, id] of Object.entries(fixture.agents)) {
        await lifecycle.commands.updateConfiguration(id as string, { name: key });
        await lifecycle.settle(id as string);
      }
    } finally { await lifecycle.close(); }
    const roster = () => db.select().from(agents).where(eq(agents.companyId, fixture.companyId)).orderBy(agents.id);
    const before = await roster();
    const runsBefore = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId)).orderBy(heartbeatRuns.id);
    const issuesBefore = await db.select().from(issues).where(eq(issues.companyId, fixture.companyId)).orderBy(issues.id);
    const reviewsBefore = await db.select().from(taskReviewDecisions).where(eq(taskReviewDecisions.companyId, fixture.companyId)).orderBy(taskReviewDecisions.id);
    const activityBefore = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    const args = ['--rename-existing-fixture', `--company-id=${fixture.companyId}`, '--company-name=Org Chart Lab (local fixtures)'];
    await run('seed-org-chart.ts', args);
    const after = await roster();
    const stable = ({ name: _name, updatedAt: _time, ...record }: (typeof before)[number]) => record;
    expect(after.map(stable)).toEqual(before.map(stable));
    expect(after.find(agent => agent.id === fixture.agents.Alex)?.name).toBe('Andy the Architect');
    expect(after.find(agent => agent.id === fixture.agents.Casey)?.name).toBe('Cody the Coder');
    expect(after.every(agent => agent.name !== before.find(old => old.id === agent.id)?.name)).toBe(true);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, fixture.companyId)).orderBy(heartbeatRuns.id)).toEqual(runsBefore);
    expect(await db.select().from(issues).where(eq(issues.companyId, fixture.companyId)).orderBy(issues.id)).toEqual(issuesBefore);
    expect(await db.select().from(taskReviewDecisions).where(eq(taskReviewDecisions.companyId, fixture.companyId)).orderBy(taskReviewDecisions.id)).toEqual(reviewsBefore);
    const activityAfter = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
    for (const item of activityBefore) expect(activityAfter.find(next => next.id === item.id)).toEqual(item);
    const renameAudit = activityAfter.filter(item => item.actorId === 'local-fixture-operator');
    expect(renameAudit).toHaveLength(12);
    expect(renameAudit.find(item => item.entityId === fixture.agents.Alex)?.details).toEqual({
      syntheticOrgFixture: true, changes: { name: { from: 'Alex', to: 'Andy the Architect' } },
    });
    expect(await readFile(file, 'utf8')).toBe(originalFile);
    await run('seed-org-chart.ts', args);
    expect(await roster()).toEqual(after);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId))).toHaveLength(activityAfter.length);
  }, 90_000);

  it('checks the whole fixture identity and every synthetic marker before the first rename', async () => {
    await run('seed-org-chart.ts');
    const file = resolve(sandbox, 'tmp/org-chart-fixture.json');
    const original = await readFile(file, 'utf8');
    const fixture = JSON.parse(original);
    const args = ['--rename-existing-fixture', `--company-id=${fixture.companyId}`, '--company-name=Org Chart Lab (local fixtures)'];
    const roster = () => db.select().from(agents).where(eq(agents.companyId, fixture.companyId)).orderBy(agents.id);
    // Leave every earlier member needing a rename: a per-member guard would
    // mutate those rows before eventually discovering Sky's missing marker.
    const reset = createOrgFixtureLifecycle(db);
    try {
      for (const [key, id] of Object.entries(fixture.agents)) {
        await reset.commands.updateConfiguration(id as string, { name: key });
        await reset.settle(id as string);
      }
    } finally { await reset.close(); }
    const before = await roster();
    await expect(run('seed-org-chart.ts', [args[0]!, args[1]!, '--company-name=Another company'])).rejects.toThrow();
    await expect(run('seed-org-chart.ts', [args[0]!, '--company-id=00000000-0000-4000-8000-000000000000', args[2]!])).rejects.toThrow();
    try {
      await writeFile(file, JSON.stringify({ ...fixture, agents: { ...fixture.agents, Sky: fixture.agents.Maya } }));
      await expect(run('seed-org-chart.ts', args)).rejects.toThrow();
    } finally { await writeFile(file, original); }
    expect(await roster()).toEqual(before);
    const target = before.find(agent => agent.id === fixture.agents.Sky)!;
    const lifecycle = createOrgFixtureLifecycle(db);
    try {
      await lifecycle.commands.updateConfiguration(target.id, { metadata: { ...target.metadata, syntheticOrgFixture: false } });
      await lifecycle.settle(target.id);
      const marked = await roster();
      await expect(run('seed-org-chart.ts', args)).rejects.toThrow();
      expect(await roster()).toEqual(marked);
    } finally {
      await lifecycle.commands.updateConfiguration(target.id, { metadata: target.metadata });
      await lifecycle.settle(target.id);
      await lifecycle.close();
    }
  }, 90_000);
});
