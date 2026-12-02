import { Router, type Request } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { issues, type Db } from '@paperclipai/db';
import { recordOrgReviewSchema } from '@paperclipai/shared';
import { z } from 'zod';
import { assertCompanyAccess, getActorInfo } from './authz.js';
import { authorizationService, issueReadSqlCondition } from '../services/authorization.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { validate } from '../middleware/validate.js';
import { readOrgChart } from '../services/org-chart/read-model.js';
import { recordReview } from '../services/org-chart/reviews.js';

const rangeSchema = z.enum(['1', '7', '30']).default('7');
function readRange(req: Request) {
  const parsed = rangeSchema.safeParse(req.query.days);
  if (!parsed.success) throw badRequest('Choose a reporting period of 1, 7 or 30 days');
  return Number(parsed.data);
}

export function orgChartRoutes(db: Db) {
  const router = Router(), access = authorizationService(db);
  async function readAccess(req: Request) {
    const id = z.uuid().safeParse(req.params.companyId);
    if (!id.success) throw badRequest('Invalid organization id');
    const companyId = id.data;
    assertCompanyAccess(req, companyId);
    const permission = await access.decide({ actor: req.actor, action: 'company_scope:read', resource: { type: 'company', companyId } });
    if (!permission.allowed) throw forbidden('Run telemetry is outside this actor\'s authorization boundary');
    return companyId;
  }
  router.get('/companies/:companyId/org-live', async (req, res) => {
    const companyId = await readAccess(req);
    res.set('Cache-Control', 'no-store');
    res.json(await readOrgChart(db, req.actor, companyId, readRange(req)));
  });
  router.get('/companies/:companyId/org-live/:agentId', async (req, res) => {
    const companyId = await readAccess(req);
    const agentId = z.uuid().safeParse(req.params.agentId);
    if (!agentId.success) throw badRequest('Invalid agent id');
    const type = req.query.taskType;
    if (type !== undefined && (typeof type !== 'string' || type.length > 128)) throw badRequest('Invalid task type');
    res.set('Cache-Control', 'no-store');
    res.json(await readOrgChart(db, req.actor, companyId, readRange(req), agentId.data, type));
  });
  router.post('/companies/:companyId/org-live/reviews/:taskId', validate(recordOrgReviewSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const taskId = z.uuid().safeParse(req.params.taskId);
    if (!taskId.success) throw badRequest('Invalid task id');
    const [task] = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, taskId.data), isNull(issues.hiddenAt), await issueReadSqlCondition(db, req.actor)));
    if (!task) throw notFound('Task not found');
    const permission = await access.decide({ actor: req.actor, action: 'issue:mutate', resource: {
      type: 'issue', companyId, issueId: task.id, projectId: task.projectId, parentIssueId: task.parentId,
      assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId, status: task.status,
    } });
    if (!permission.allowed) throw forbidden(permission.explanation);
    const actor = getActorInfo(req);
    const result = await recordReview(db, companyId, task.id, req.body, { actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId });
    res.status(result.created ? 201 : 200).json(result.review);
  });
  return router;
}
