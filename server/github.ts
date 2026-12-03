import type { RawIssue } from '../shared/types';

const API = 'https://api.github.com/graphql';
const DAY = 86_400_000;
const daysSince = (iso?: string | null) => (iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / DAY)) : 0);

export class GitHubError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

async function gql<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'mission-control' },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) throw new GitHubError('GitHub rejected the token (401). Check GITHUB_TOKEN.', 401);
  if (!res.ok) throw new GitHubError(`GitHub API returned ${res.status}`, res.status);
  const json = (await res.json()) as { data?: T; errors?: { message: string; type?: string }[] };
  if (json.errors?.length) {
    const nf = json.errors.find((e) => e.type === 'NOT_FOUND');
    throw new GitHubError(nf ? 'Repository not found, or the token cannot see it.' : json.errors.map((e) => e.message).join('; '), nf ? 404 : 502);
  }
  return json.data as T;
}

const ISSUES = /* GraphQL */ `
query Issues($owner: String!, $name: String!, $cursor: String, $statusField: String!) {
  repository(owner: $owner, name: $name) {
    issues(first: 50, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}, filterBy: {states: [OPEN, CLOSED]}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body url state stateReason createdAt closedAt updatedAt
        comments { totalCount }
        labels(first: 20) { nodes { name } }
        milestone { title }
        assignees(first: 5) { nodes { login } }
        parent { number }
        closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
          nodes { number state merged isDraft additions deletions url createdAt mergedAt mergeQueueEntry { position } }
        }
        projectItems(first: 5) {
          nodes {
            fieldValueByName(name: $statusField) {
              ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt }
            }
          }
        }
      }
    }
  }
}`;

interface IssueNode {
  number: number; title: string; body: string; url: string; state: 'OPEN' | 'CLOSED';
  stateReason: 'COMPLETED' | 'NOT_PLANNED' | 'REOPENED' | null; createdAt: string; closedAt: string | null; updatedAt: string;
  comments: { totalCount: number }; labels: { nodes: { name: string }[] }; milestone: { title: string } | null;
  assignees: { nodes: { login: string }[] }; parent: { number: number } | null;
  closedByPullRequestsReferences: { nodes: { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; merged: boolean; isDraft: boolean; additions: number; deletions: number; url: string; createdAt: string; mergedAt: string | null; mergeQueueEntry: { position: number } | null }[] };
  projectItems: { nodes: { fieldValueByName: { name: string; updatedAt: string } | null }[] };
}

/** Fetch every issue in a repo and map it to the adapter's RawIssue shape. */
export async function fetchIssues(token: string, repo: string, statusField = 'Status', max = 1000): Promise<RawIssue[]> {
  const [owner, name] = repo.split('/');
  const out: RawIssue[] = [];
  let cursor: string | null = null;
  do {
    const data: { repository: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: IssueNode[] } } | null } =
      await gql(token, ISSUES, { owner, name, cursor, statusField });
    if (!data.repository) throw new GitHubError('Repository not found, or the token cannot see it.', 404);
    const page = data.repository.issues;
    for (const n of page.nodes) out.push(mapIssue(n));
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor && out.length < max);
  return out;
}

function mapIssue(n: IssueNode): RawIssue {
  const prs = n.closedByPullRequestsReferences.nodes;
  const pr = prs.find((p) => p.merged) ?? prs.find((p) => p.state === 'OPEN') ?? prs[0];
  const proj = n.projectItems.nodes.map((x) => x.fieldValueByName).find(Boolean) ?? null;
  // "days in status": from the board's last change when known, else from the most recent lifecycle event we can see.
  const since = proj?.updatedAt ?? pr?.mergedAt ?? pr?.createdAt ?? n.closedAt ?? n.createdAt;
  return {
    number: n.number, title: n.title, body: n.body ?? '', url: n.url,
    state: n.state === 'OPEN' ? 'open' : 'closed',
    stateReason: n.stateReason ? (n.stateReason.toLowerCase() as RawIssue['stateReason']) : null,
    labels: n.labels.nodes, milestone: n.milestone, assignees: n.assignees.nodes, comments: n.comments.totalCount,
    pull_request: pr ? { number: pr.number, state: pr.state === 'OPEN' ? 'open' : 'closed', merged: pr.merged, draft: pr.isDraft, additions: pr.additions, deletions: pr.deletions, url: pr.url, mergedAt: pr.mergedAt, queuePosition: pr.mergeQueueEntry ? pr.mergeQueueEntry.position : null } : null,
    // Test counts come from CI artifacts (junit.xml); additions are a reasonable proxy for size until those are wired up.
    metrics: { loc: pr ? pr.additions : 0, tests: 0, failing: 0 },
    days_in_status: daysSince(since), project_status: proj?.name ?? null, parent: n.parent?.number ?? null,
  };
}

/** Read an optional .github/control-center.json from the repository's default branch. */
export async function fetchRepoConfig(token: string, repo: string): Promise<unknown | null> {
  const [owner, name] = repo.split('/');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await gql(token, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){object(expression:"HEAD:.github/control-center.json"){... on Blob{text}}}}`, { owner, name });
  const text = data.repository?.object?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new GitHubError('.github/control-center.json is not valid JSON.', 422); }
}

/* ---------- REST (Send to Claude and the orchestrator status) ---------- */

async function rest<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'mission-control', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new GitHubError('GitHub rejected the token (401). Check GITHUB_TOKEN.', 401);
  if (res.status === 403 || res.status === 404) {
    const msg = ((await res.json().catch(() => ({}))) as { message?: string }).message ?? '';
    throw new GitHubError(method === 'GET' ? `GitHub returned ${res.status} for ${path}. ${msg}`.trim()
      : `GitHub refused to change the issue (${res.status}). The server token needs Issues: read and write. ${msg}`.trim(), res.status);
  }
  if (!res.ok) throw new GitHubError(`GitHub API returned ${res.status} for ${path}`, res.status);
  return (res.status === 204 ? null : await res.json()) as T;
}

export interface IssueReadiness {
  number: number; title: string; state: 'open' | 'closed';
  labels: { name: string }[]; assignees: { login: string }[];
  openBlockers: { number: number; title: string }[]; openSubIssues: number;
}

/** An issue plus its open "blocked by" issues and open sub-issues, straight from GitHub (not cached). */
export async function fetchReadiness(token: string, repo: string, n: number): Promise<IssueReadiness> {
  type I = { number: number; title: string; state: 'open' | 'closed'; labels: { name: string }[]; assignees: { login: string }[]; sub_issues_summary?: { total: number; completed: number } };
  const [issue, blockers] = await Promise.all([
    rest<I>(token, 'GET', `/repos/${repo}/issues/${n}`),
    rest<I[]>(token, 'GET', `/repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`).catch((e) => {
      if (e instanceof GitHubError && e.status === 404) return [] as I[]; // dependencies not enabled for this repo
      throw e;
    }),
  ]);
  const sub = issue.sub_issues_summary;
  return {
    number: issue.number, title: issue.title, state: issue.state,
    labels: issue.labels.map((l) => ({ name: typeof l === 'string' ? l : l.name })), assignees: issue.assignees ?? [],
    openBlockers: blockers.filter((b) => b.state === 'open').map((b) => ({ number: b.number, title: b.title })),
    openSubIssues: sub ? sub.total - sub.completed : 0,
  };
}

export async function addLabels(token: string, repo: string, n: number, labels: string[]) {
  await rest(token, 'POST', `/repos/${repo}/issues/${n}/labels`, { labels });
}
/** An issue's comments, oldest first (the latest 100). */
export async function fetchComments(token: string, repo: string, n: number): Promise<{ body: string; created_at: string; html_url: string; user?: { type?: string } }[]> {
  const head = await rest<{ comments: number }>(token, 'GET', `/repos/${repo}/issues/${n}`);
  const page = Math.max(1, Math.ceil(head.comments / 100));
  return rest(token, 'GET', `/repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
}
export async function addComment(token: string, repo: string, n: number, body: string) {
  await rest(token, 'POST', `/repos/${repo}/issues/${n}/comments`, { body });
}

/** Bodies of the open issues labelled mc:orchestrator: one per orchestrator host. */
export async function fetchStatusBodies(token: string, repo: string, label: string): Promise<string[]> {
  const list = await rest<{ body: string | null; pull_request?: unknown }[]>(token, 'GET', `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=20`);
  return list.filter((i) => !i.pull_request).map((i) => i.body ?? '');
}
