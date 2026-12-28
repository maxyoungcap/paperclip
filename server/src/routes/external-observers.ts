import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Db } from '@paperclipai/db';
import { assertAuthenticated, assertInstanceAdmin, assertCompanyAccess } from './authz.js';
import { badRequest, payloadTooLarge } from '../errors.js';
import { externalObserverService } from '../services/external-observers/index.js';
import { MAX_BATCH_BYTES } from '../services/external-observers/validation.js';
import { capacityEvidenceServiceFromDb, type CapacityEvidenceService } from '../services/org-chart/capacity-evidence.js';
/** Strict initial audience: no agent-key or nonadministrator observer transport. */
export function externalObserverRoutes(db: Db, options: { capacityEvidence?: CapacityEvidenceService } = {}) {
  const router = Router(), service = externalObserverService(db), capacity = options.capacityEvidence ?? capacityEvidenceServiceFromDb(db);
  function access(req: Request) {
    assertAuthenticated(req); assertInstanceAdmin(req);
    const parsed = z.uuid().safeParse(req.params.companyId);
    if (!parsed.success) throw badRequest('Invalid company id');
    assertCompanyAccess(req, parsed.data);
    return parsed.data;
  }
  function id(req: Request, key: string) { const parsed = z.uuid().safeParse(req.params[key]); if (!parsed.success) throw badRequest('Invalid observer identity'); return parsed.data; }
  router.use('/companies/:companyId/org-observers', (req, res, next) => { access(req); res.set('Cache-Control', 'no-store'); next(); });
  router.post('/companies/:companyId/org-observers', async (req, res) => { const companyId = access(req); res.status(201).json(await service.enroll(companyId, req.body, req.actor.userId ?? 'instance-admin')); });
  router.get('/companies/:companyId/org-observers', async (req, res) => { res.json(await service.list(access(req))); });
  router.get('/companies/:companyId/org-observers/:sourceId/roster', async (req, res) => { res.json(await service.roster(access(req), id(req, 'sourceId'))); });
  router.post('/companies/:companyId/org-observers/:sourceId/roster/reconcile', async (req, res) => {
    const companyId = access(req);
    res.json(await service.reconcile(companyId, id(req, 'sourceId'), req.body, (req as Request & { rawBody?: Buffer }).rawBody, req.actor.userId ?? 'instance-admin'));
  });
  router.get('/companies/:companyId/org-observers/:sourceId/status', async (req, res) => { res.json(await service.status(access(req), id(req, 'sourceId'))); });
  // Read-only local capacity evidence. Registered BEFORE the generic detail so
  // the exact path wins. The audience is exactly the existing observer chain in
  // access(): authenticated board actor whose server-asserted source is
  // 'local_implicit' OR isInstanceAdmin is true (assertInstanceAdmin), plus the
  // existing mandatory company access. No redundant flag-only predicate: a
  // legitimate local operator must not be rejected, and 401/403 are raised
  // before any snapshot IO and never carry counts.
  router.get('/companies/:companyId/org-observers/:sourceId/capacity-evidence', async (req, res) => {
    res.json(await capacity.read(access(req), id(req, 'sourceId')));
  });
  router.get('/companies/:companyId/org-observers/:sourceId', async (req, res) => { res.json(await service.detail(access(req), id(req, 'sourceId'))); });
  router.get('/companies/:companyId/org-observers/:sourceId/agents/:externalAgentId', async (req, res) => { res.json(await service.detail(access(req), id(req, 'sourceId'), id(req, 'externalAgentId'))); });
  router.post('/companies/:companyId/org-observers/:sourceId/batches', async (req, res) => {
    const companyId = access(req);
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (Number(req.headers['content-length'] ?? 0) > MAX_BATCH_BYTES || (rawBody && rawBody.length > MAX_BATCH_BYTES)) throw payloadTooLarge('Observation batch exceeds 256 KiB');
    const result = await service.ingest(companyId, id(req, 'sourceId'), req.body, req.actor.userId ?? 'instance-admin');
    res.status(result.replayed ? 200 : 201).json(result);
  });
  return router;
}
