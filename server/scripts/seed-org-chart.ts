/** Isolated, credential-free evidence fixtures. Never starts agent execution. */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentLifecycle, configureAgentLifecycle } from '../src/modules/agent-lifecycle/index.js';
import { createAgentLifecycleEffects } from '../src/services/agent-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, taskReviewDecisions, type Db } from '@paperclipai/db';
import { ORG_FIXTURE_COMPANY_NAME, ORG_FIXTURE_DISPLAY_NAMES } from '../../scripts/org-fixture-display-names.mjs';

/** Trusted synthetic data only: lifecycle owns all agent writes, while host/provider
 * preparation, durable agent files, wake notifications and execution scheduling
 * are deliberately absent. The synthetic driver records no provider verification. */
export function createOrgFixtureLifecycle(db: Db, recordNameChanges = false) {
  const effects = {
    ...createAgentLifecycleEffects(),
    setupRequiresPreparation: async () => false,
    environmentRequiresNewPlugin: async () => false,
    notifyWork: async () => {},
    beforeStatusChange: async () => {},
    beforeConnectionEligibilityRestore: async () => {},
    prepareHire: async (_db: Db, _companyId: string, data: Parameters<ReturnType<typeof createAgentLifecycle>['requestHire']>[1]) => data,
    initializeHire: async () => {},
    lockConfigurationInteractions: async (_db: Db, _id: string, _data: unknown, options: Parameters<ReturnType<typeof createAgentLifecycle>['updateConfiguration']>[2]) => options,
    prepareConfiguration: async (_db: Db, _current: unknown, data: Parameters<ReturnType<typeof createAgentLifecycle>['updateConfiguration']>[1]) => data,
    completeConfiguration: async (...[tx, current, updated, patch]: Parameters<ReturnType<typeof createAgentLifecycleEffects>['completeConfiguration']>) => {
      if (!recordNameChanges || !updated || patch.name === undefined || patch.name === current.name) return;
      await tx.insert(activityLog).values({ companyId: current.companyId, actorType: 'user', actorId: 'local-fixture-operator',
        action: 'agent.updated', entityType: 'agent', entityId: current.id,
        details: { syntheticOrgFixture: true, changes: { name: { from: current.name, to: updated.name } } } });
    },
  };
  const worker = configureAgentLifecycle(db, effects, {
    requiredPluginIds: async () => [],
    runHost: async () => 'complete',
    runPlugin: async () => 'complete',
    // No onReady callback: no heartbeat/dispatch scheduler exists in this script.
  });
  return { commands: createAgentLifecycle(db, effects), settle: worker.process, close: worker.stop };
}

/** Explicit maintenance of the *existing* synthetic fixture, never an import or
 * a general company rename. Validate the complete roster before its first write.
 * Lifecycle commands receive the ROOT db; no scheduler/provider is installed. */
async function renameExistingFixture(db: Db) {
  const option = (name: string) => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
  const companyId = option('company-id');
  if (!companyId || option('company-name') !== ORG_FIXTURE_COMPANY_NAME) throw new Error('Explicit fixture company-id and exact company-name required');
  const fixture = JSON.parse(await readFile('../tmp/org-chart-fixture.json', 'utf8'));
  const keys = Object.keys(ORG_FIXTURE_DISPLAY_NAMES);
  if (fixture.companyId !== companyId || !fixture.agents || Array.isArray(fixture.agents)
    || Object.keys(fixture.agents).length !== keys.length || keys.some(key => typeof fixture.agents[key] !== 'string')
    || new Set(Object.values(fixture.agents)).size !== keys.length) throw new Error('Fixture manifest must identify all twelve unique original agents');
  const [company] = await db.select().from(companies).where(and(eq(companies.id, companyId), eq(companies.name, ORG_FIXTURE_COMPANY_NAME)));
  if (!company || company.issuePrefix !== fixture.prefix) throw new Error('Exact local fixture company identity not found');
  const roster = await db.select().from(agents).where(eq(agents.companyId, company.id));
  if (roster.length !== keys.length || keys.some(key => !roster.some(agent => agent.id === fixture.agents[key]))
    || roster.some(agent => agent.metadata?.syntheticOrgFixture !== true)) throw new Error('All twelve stored agents must belong to this fixture and carry its synthetic marker');
  const lifecycle = createOrgFixtureLifecycle(db, true);
  let renamed = 0;
  try {
    for (const key of keys) {
      const agent = roster.find(item => item.id === fixture.agents[key])!;
      const name = ORG_FIXTURE_DISPLAY_NAMES[key as keyof typeof ORG_FIXTURE_DISPLAY_NAMES];
      if (agent.name === name) continue;
      await lifecycle.commands.updateConfiguration(agent.id, { name });
      await lifecycle.settle(agent.id);
      renamed++;
    }
  } finally { await lifecycle.close(); }
  console.log(JSON.stringify({ companyId: company.id, renamed, agents: keys.length }));
}

async function main() {
const url = process.env.DATABASE_URL;
if (!url || process.env.PAPERCLIP_ORG_FIXTURE !== 'true') throw new Error('Set DATABASE_URL and PAPERCLIP_ORG_FIXTURE=true for an isolated local fixture database');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Fixture writes require a loopback database');
const db = createDb(url);
if (process.argv.includes('--rename-existing-fixture')) {
  try { await renameExistingFixture(db); } finally { await db.$client.end(); }
  return;
}
const now = Date.now(), minute = 60_000, day = 86_400_000;
const name = ORG_FIXTURE_COMPANY_NAME;
const [previous] = await db.select().from(companies).where(eq(companies.name, name));
if (previous) {
  console.log(JSON.stringify({ companyId: previous.id, prefix: previous.issuePrefix, reused: true }));
  await db.$client.end(); process.exit(0);
}
const companyId = randomUUID(), prefix = `ORG${companyId.slice(0, 3).toUpperCase()}`;
const ids = Object.fromEntries(Object.keys(ORG_FIXTURE_DISPLAY_NAMES).map(n => [n, randomUUID()]));
let issueNumber = 0;
const taskIds: Record<string, string> = {}, runIds: Record<string, string> = {};
await db.insert(companies).values({ id: companyId, name, issuePrefix: prefix, issueCounter: 1000, requireBoardApprovalForNewAgents: false });
const lifecycle = createOrgFixtureLifecycle(db);
  for (const [name, id] of Object.entries(ids)) {
    const lead = ['Alex', 'Devon', 'Sam'].includes(name);
    await lifecycle.commands.requestHire(companyId, { id, name: ORG_FIXTURE_DISPLAY_NAMES[name as keyof typeof ORG_FIXTURE_DISPLAY_NAMES], role: name === 'Maya' ? 'ceo' : lead ? 'manager' : 'engineer',
      title: name === 'Maya' ? 'Company coordinator' : name === 'Alex' ? 'Platform lead' : name === 'Devon' ? 'Operations lead' : name === 'Sam' ? 'Quality lead' : 'Product engineer',
      reportsTo: name === 'Maya' ? null : lead ? ids.Maya : ['Jules', 'Quinn', 'Kai'].includes(name) ? ids.Devon : ['Robin', 'Sky'].includes(name) ? ids.Sam : ids.Alex,
      adapterType: ['Casey', 'Sam'].includes(name) ? 'claude_local' : 'codex_local',
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: name === 'Casey' ? 2 : 1 } },
      status: name === 'Devon' ? 'paused' : 'idle',
      metadata: { syntheticOrgFixture: true },
      pauseReason: name === 'Devon' ? 'Monthly budget limit' : null, pausedAt: name === 'Devon' ? new Date(now - 60 * minute) : null,
    });
    await lifecycle.settle(id);
  }
await db.transaction(async tx => {
  async function task(key: string, title: string, agent: string, status = 'todo', type = 'build') {
    const id = randomUUID(); taskIds[key] = id; issueNumber++;
    await tx.insert(issues).values({ id, companyId, title, identifier: `${prefix}-${issueNumber}`, issueNumber,
      assigneeAgentId: ids[agent], status, kvLabels: { type },
      unblockDescriptor: status === 'blocked' ? { owner: 'board', action: 'Security approval for the deployment' } : null });
    return id;
  }
  async function run(key: string, agent: string, taskId: string, start: number, finish: number | null, extra: Record<string, unknown> = {}) {
    const id = randomUUID(); runIds[key] = id;
    await tx.insert(heartbeatRuns).values({ id, companyId, agentId: ids[agent]!, issueId: taskId, scopeKind: 'issue',
      status: finish === null ? 'running' : 'succeeded', startedAt: new Date(start), finishedAt: finish === null ? null : new Date(finish),
      runtimeMode: 'legacy', driverKind: ['Casey', 'Sam'].includes(agent) ? 'claude' : 'codex', contextSnapshot: { issueId: taskId }, ...extra });
    return id;
  }
  for (const [agent, title, elapsed] of [
    ['Alex', 'Ship the release pipeline', 10], ['Casey', 'Improve document imports', 6], ['Rae', 'Prototype the validation API', 3],
    ['Jules', 'Deploy the security update', 12], ['Kai', 'Recover the stale runtime', 8], ['Lee', 'Finish the queue processor', 5],
  ] as const) {
    const taskId = await task(agent, title, agent, agent === 'Jules' ? 'blocked' : agent === 'Casey' ? 'in_review' : 'in_progress');
    await run(`${agent}-active`, agent, taskId, now - elapsed * minute, null,
      agent === 'Kai' ? { controllerLeaseExpiresAt: new Date(now - minute) } : {});
    const count = agent === 'Rae' ? 2 : 6;
    for (let n = 0; n < count; n++) {
      const historyTask = await task(`${agent}-history-${n}`, `${agent} build ${n + 1}`, agent, 'done');
      const finish = now - (n + 1) * day;
      await run(`${agent}-history-${n}`, agent, historyTask, finish - (20 + 10 * n) * minute, finish);
    }
  }
  const queued = await task('queued', 'Next committed queue candidate', 'Lee', 'todo');
  await tx.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId: ids.Lee!, issueId: queued, scopeKind: 'issue', status: 'queued', contextSnapshot: { issueId: queued } });
  await task('assigned', 'Plan the next onboarding test', 'Quinn', 'todo', 'test');
  const accepted = await task('accepted', 'Publish the integration guide', 'Alex', 'done', 'docs');
  const acceptedRun = await run('accepted', 'Alex', accepted, now - 2 * day, now - 2 * day + 20 * minute);
  const revision = await task('revision', 'Harden the task export', 'Casey', 'done');
  const one = await run('revision-one', 'Alex', revision, now - 2 * day + 60 * minute, now - 2 * day + 80 * minute);
  const two = await run('revision-two', 'Casey', revision, now - 2 * day + 100 * minute, now - 2 * day + 130 * minute);
  await run('revision-overlap', 'Casey', revision, now - 2 * day + 110 * minute, now - 2 * day + 125 * minute);
  const retry = await run('technical-retry', 'Casey', revision, now - 2 * day + 155 * minute, now - 2 * day + 165 * minute, { status: 'failed', retryOfRunId: two });
  const three = await run('revision-three', 'Casey', revision, now - 2 * day + 160 * minute, now - 2 * day + 190 * minute);
  for (const [taskId, runId, agent, outcome, submittedAt, decidedAt] of [
    [accepted, acceptedRun, 'Alex', 'accepted', now - 2 * day + 20 * minute, now - 2 * day + 25 * minute],
    [revision, one, 'Alex', 'changes_requested', now - 2 * day + 80 * minute, now - 2 * day + 90 * minute],
    [revision, two, 'Casey', 'changes_requested', now - 2 * day + 130 * minute, now - 2 * day + 145 * minute],
    [revision, three, 'Casey', 'accepted', now - 2 * day + 190 * minute, now - 2 * day + 200 * minute],
  ] as const) await tx.insert(taskReviewDecisions).values({ companyId, issueId: taskId, runId, submitterAgentId: ids[agent]!,
    reviewerType: 'agent', reviewerId: ids.Sam!, outcome, submittedAt: new Date(submittedAt), decidedAt: new Date(decidedAt) });
  await tx.insert(activityLog).values({ companyId, actorType: 'agent', actorId: ids.Maya!, action: 'issue.updated', entityType: 'issue', entityId: revision,
    agentId: ids.Maya!, createdAt: new Date(now - 2 * day + 95 * minute), details: { changes: { assigneeAgentId: { from: ids.Alex, to: ids.Casey } } } });
  void retry;
});
await lifecycle.close();
const result = { companyId, prefix, agents: ids, tasks: taskIds, runs: runIds };
await mkdir('../tmp', { recursive: true });
await writeFile('../tmp/org-chart-fixture.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
await db.$client.end();
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main();
