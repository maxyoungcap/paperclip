import type { ExternalObserverSourceStatus, ExternalObserverSourceProjection, ExternalObserverAgentDetail, CapacityEvidenceResponse } from '@paperclipai/shared';
import { api } from './client';

export const externalObserversApi = {
  sources: (companyId: string) => api.get<{ sources: ExternalObserverSourceStatus[] }>(`/companies/${companyId}/org-observers`),
  source: (companyId: string, sourceId: string) => api.get<ExternalObserverSourceProjection>(`/companies/${companyId}/org-observers/${sourceId}`),
  agent: (companyId: string, sourceId: string, agentId: string) => api.get<ExternalObserverAgentDetail>(`/companies/${companyId}/org-observers/${sourceId}/agents/${agentId}`),
  capacityEvidence: (companyId: string, sourceId: string) => api.get<CapacityEvidenceResponse>(`/companies/${companyId}/org-observers/${sourceId}/capacity-evidence`),
};
