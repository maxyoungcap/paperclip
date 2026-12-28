/** Adds a recorded handoff and overlapping active work to the isolated fixture. */
import { createOrgFixtureLifecycle } from './seed-org-chart.js';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from '@paperclipai/db';
const url = process.env.DATABASE_URL;
if (!url || process.env.PAPERCLIP_ORG_FIXTURE !== 'true' || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Explicit loopback fixture database required');
const file = '../tmp/org-chart-fixture.json';
const fixture = JSON.parse(await readFile(file, 'utf8')) as { companyId: string; prefix: string; agents: Record<string, string>; tasks: Record<string, string>; runs: Record<string, string> };
const db = createDb(url);
const [company] = await db.select().from(companies).where(and(eq(companies.id, fixture.companyId), eq(companies.name, 'Org Chart Lab (local fixtures)')));
if (!company) throw new Error('Local fixture company not found');
if (process.argv.includes('--refresh-only')) {
  const now = Date.now();
  for (const [name, elapsed] of [['Alex', 10], ['Casey', 6], ['Rae', 3], ['Jules', 12], ['Kai', 8], ['Lee', 5]] as const) {
    const id = fixture.runs[`${name}-active`];
    if (id) await db.update(heartbeatRuns).set({ startedAt: new Date(now - elapsed * 60_000), ...(name === 'Kai' ? { controllerLeaseExpiresAt: new Date(now - 60_000) } : {}) })
      .where(and(eq(heartbeatRuns.companyId, company.id), eq(heartbeatRuns.id, id), eq(heartbeatRuns.status, 'running')));
  }
  if (fixture.runs['Casey-parallel']) await db.update(heartbeatRuns).set({ startedAt: new Date(now - 120_000) }).where(and(eq(heartbeatRuns.companyId, company.id), eq(heartbeatRuns.id, fixture.runs['Casey-parallel']), eq(heartbeatRuns.status, 'running')));
} else if (!fixture.runs['Casey-parallel']) {
  const taskId = randomUUID(), runId = randomUUID(), now = new Date();
  const lifecycle = createOrgFixtureLifecycle(db);
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, company.id), eq(agents.id, fixture.agents.Casey!)));
    if (!agent) throw new Error('Fixture reviser not found');
  await lifecycle.commands.updateConfiguration(agent.id, { runtimeConfig: { ...agent.runtimeConfig, heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 3 } } });
  await lifecycle.settle(agent.id);
  await lifecycle.close();
  await db.transaction(async tx => {
    const number = company.issueCounter + 1;
    await tx.update(companies).set({ issueCounter: number }).where(eq(companies.id, company.id));
    await tx.insert(issues).values({ id: taskId, companyId: company.id, identifier: `${fixture.prefix}-${number}`, issueNumber: number,
      title: 'Review the component audit', status: 'in_review', assigneeAgentId: fixture.agents.Sam!, kvLabels: { type: 'test' } });
    await tx.update(issues).set({ assigneeAgentId: agent.id }).where(eq(issues.id, taskId));
    await tx.insert(heartbeatRuns).values({ id: runId, companyId: company.id, agentId: agent.id, scopeKind: 'issue', issueId: taskId,
      status: 'running', startedAt: now, runtimeMode: 'legacy', driverKind: 'claude', contextSnapshot: { issueId: taskId } });
    await tx.insert(activityLog).values({ companyId: company.id, actorType: 'user', actorId: 'local-board', action: 'issue.updated', entityType: 'issue', entityId: taskId,
      createdAt: now, details: { changes: { assigneeAgentId: { from: fixture.agents.Sam, to: agent.id } } } });
  });
  fixture.tasks.parallel = taskId; fixture.runs['Casey-parallel'] = runId;
  await writeFile(file, JSON.stringify(fixture, null, 2));
}
console.log(JSON.stringify({ companyId: company.id, agentId: fixture.agents.Casey, runId: fixture.runs['Casey-parallel'] }));
await db.$client.end();
