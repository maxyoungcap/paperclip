import type { OrgAgentDetail, OrgLiveChart } from '@paperclipai/shared';
import { api } from './client';
export const orgChartApi = {
  chart: (companyId: string, days: number) => api.get<OrgLiveChart>(`/companies/${companyId}/org-live?days=${days}`),
  agent: (companyId: string, agentId: string, days: number, taskType: string) => api.get<OrgAgentDetail>(`/companies/${companyId}/org-live/${agentId}?days=${days}${taskType ? `&taskType=${encodeURIComponent(taskType)}` : ''}`),
  review: (companyId: string, taskId: string, runId: string, outcome: 'accepted' | 'changes_requested') => api.post(`/companies/${companyId}/org-live/reviews/${taskId}`, { runId, outcome }),
};
