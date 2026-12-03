import type { AgentInfo, AgentsConfig } from './agents';

/** Raw issue shape the adapter consumes. The server maps GitHub API responses into this. */
export interface RawPR {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  draft?: boolean;
  additions: number;
  deletions: number;
  url?: string;
  /** ISO time the PR was merged, when known. */
  mergedAt?: string | null;
  /** GitHub's merge-queue position (lower merges sooner), or null when the PR isn't queued. */
  queuePosition?: number | null;
}
export interface RawIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  stateReason?: 'completed' | 'not_planned' | 'reopened' | null;
  labels: { name: string }[];
  milestone: { title: string } | null;
  assignees: { login: string }[];
  comments: number;
  pull_request: RawPR | null;
  metrics: { loc: number; tests: number; failing: number };
  days_in_status: number;
  project_status: string | null;
  parent?: number | null;
  url?: string;
}

export type Stage = 'backlog' | 'progress' | 'pr' | 'merged';
export const STAGES: Stage[] = ['backlog', 'progress', 'pr', 'merged'];

export interface StatusDef {
  id: string;
  label: string;
  stage: Stage;
  /** palette token (backlog | progress | pr | qa | merged) or a #hex colour */
  color: string;
  rule?: string;
}
export type DimensionSource = 'status' | 'milestone' | 'assignee' | `label:${string}`;
export interface DimensionDef {
  id: string;
  label: string;
  from: DimensionSource;
  order?: string[];
}
export type LinkRule = 'body-references' | 'sub-issues' | `strand:${string}`;

export interface RepoConfig {
  repo: string;
  name: string;
  itemNoun: string;
  key: { pattern: string | null };
  statusSource: 'derived' | `project:${string}`;
  statuses: StatusDef[];
  dimensions: DimensionDef[];
  primary: string;
  priority: string | null;
  filters: string[];
  links: LinkRule[];
  /** Send to Claude and the laptop orchestrator (shared/agents.ts). */
  agents?: AgentsConfig;
}

export interface GraphNode {
  id: string;
  issue: number;
  title: string;
  text: string;
  body: string;
  status: string;
  stage: Stage;
  dim: Record<string, string>;
  labels: string[];
  milestone: string | null;
  who: string | null;
  comments: number;
  pr: number | null;
  prDraft: boolean;
  /** The linked PR is merged. */
  prMerged: boolean;
  /** ISO time the linked PR was merged, when known. */
  prMergedAt: string | null;
  /** The linked PR's merge-queue position (lower merges sooner), or null when it isn't queued. */
  prQueue: number | null;
  loc: number;
  tests: number;
  fail: number;
  age: number;
  url?: string;
  agent: AgentInfo;
}
export interface GraphLink {
  source: string;
  target: string;
  kind: 'ref' | 'strand' | 'parent';
}
export interface Group {
  id: string;
  label: string;
  order: string[];
  names: Record<string, string>;
}
export interface Graph {
  config: RepoConfig;
  nodes: GraphNode[];
  links: GraphLink[];
  groups: Group[];
}

/** API payloads */
export interface RepoSummary {
  repo: string;
  name: string;
}
export interface RepoPayload {
  config: RepoConfig;
  issues: RawIssue[];
  source: 'github';
  fetchedAt: string;
}
