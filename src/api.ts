import type { OrchestratorStatus, ThreadEntry } from '../shared/agents';
import type { RepoConfig, RepoPayload, RepoSummary } from '../shared/types';

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  return body as T;
}
async function post<T>(url: string, data: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  return body as T;
}
const path = (repo: string) => repo.split('/').map(encodeURIComponent).join('/');

export const api = {
  repos: () => get<{ repos: RepoSummary[]; github: boolean }>('/api/repos'),
  repo: (repo: string, fresh = false) => get<RepoPayload>(`/api/repos/${path(repo)}${fresh ? '?fresh=1' : ''}`),
  detect: (repo: string) => get<{ config: RepoConfig; issueCount: number }>(`/api/detect/${path(repo)}`),
  readiness: (repo: string, n: number) => get<Readiness>(`/api/repos/${path(repo)}/issues/${n}/readiness`),
  dispatch: (repo: string, issues: number[], note: string, run: { model?: string; effort?: string } = {}) => post<{ results: DispatchResult[] }>(`/api/repos/${path(repo)}/dispatch`, { issues, note, ...run }),
  agent: (repo: string, n: number) => get<{ question: ThreadEntry | null; entries: ThreadEntry[] }>(`/api/repos/${path(repo)}/issues/${n}/agent`),
  reply: (repo: string, n: number, body: string) => post<{ ok: true }>(`/api/repos/${path(repo)}/issues/${n}/reply`, { body }),
  orchestrator: (repo: string) => get<{ status: OrchestratorStatus | null; online: boolean }>(`/api/repos/${path(repo)}/orchestrator`),
};
export interface Readiness { number: number; title: string; openBlockers: { number: number; title: string }[]; openSubIssues: number; check: { ok: boolean; reason: string } }
export interface DispatchResult { issue: number; queued: boolean; reason: string }
