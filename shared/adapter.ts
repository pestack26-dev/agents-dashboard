import { STATUS_LABEL, agentInfo } from './agents';
import type {
  DimensionDef, Graph, GraphLink, GraphNode, Group, RawIssue, RepoConfig, Stage, StatusDef,
} from './types';

/** Resolve an issue's status id from config. */
export function resolveStatus(raw: RawIssue, cfg: RepoConfig): string {
  const first = cfg.statuses[0].id;
  const byStage = (s: Stage) => (cfg.statuses.find((x) => x.stage === s) ?? cfg.statuses[0]).id;
  if (cfg.statusSource.startsWith('project:')) {
    const hit = raw.project_status && cfg.statuses.find((s) => s.id.toLowerCase() === raw.project_status!.toLowerCase());
    if (hit) return hit.id;
    // fall back to derived rules when the issue is not on the board
  }
  const pr = raw.pull_request;
  const labels = raw.labels.map((l) => l.name);
  if (pr?.merged || (raw.state === 'closed' && raw.stateReason !== 'not_planned' && !pr)) return byStage('merged');
  if (pr && pr.state === 'open' && !pr.draft) return byStage('pr');
  if (pr?.draft || labels.includes('status:in-progress') || raw.assignees.length) return byStage('progress');
  return first;
}

export function dimValue(raw: RawIssue, dim: DimensionDef, status: string): string {
  if (dim.from === 'status') return status;
  if (dim.from === 'milestone') return raw.milestone ? raw.milestone.title : 'No milestone';
  if (dim.from === 'assignee') return raw.assignees[0]?.login ?? 'unassigned';
  if (dim.from.startsWith('label:')) {
    const p = dim.from.slice(6) + ':';
    const l = raw.labels.find((x) => x.name.startsWith(p));
    return l ? l.name.slice(p.length) : 'none';
  }
  return '—';
}

const RELATED = /\n\s*Related:/i;

export function normalize(cfg: RepoConfig, raws: RawIssue[]): GraphNode[] {
  const re = cfg.key.pattern ? new RegExp(cfg.key.pattern) : null;
  return raws
    .filter((r) => r.stateReason !== 'not_planned' && !r.labels.some((l) => l.name === STATUS_LABEL))
    .map((raw) => {
      let id = '#' + raw.number;
      let title = raw.title;
      if (re) {
        const m = raw.title.match(re);
        if (m) { id = m[1]; title = raw.title.slice(m[0].length); }
      }
      const status = resolveStatus(raw, cfg);
      const S = cfg.statuses.find((s) => s.id === status) ?? cfg.statuses[0];
      const dim: Record<string, string> = {};
      cfg.dimensions.forEach((d) => (dim[d.id] = dimValue(raw, d, status)));
      const pr = raw.pull_request;
      return {
        id, issue: raw.number, title, text: raw.body.split(RELATED)[0].trim() || '(no description)', body: raw.body,
        status, stage: S.stage, dim, labels: raw.labels.map((l) => l.name), milestone: raw.milestone?.title ?? null,
        who: raw.assignees[0]?.login ?? null, comments: raw.comments, pr: pr ? pr.number : null, prDraft: !!pr?.draft,
        prMerged: !!pr?.merged, prMergedAt: pr?.mergedAt ?? null, prQueue: pr?.queuePosition ?? null,
        loc: raw.metrics.loc, tests: raw.metrics.tests, fail: raw.metrics.failing, age: raw.days_in_status, url: raw.url,
        agent: agentInfo(raw.labels.map((l) => l.name)),
      };
    });
}

export function buildLinks(cfg: RepoConfig, nodes: GraphNode[], raws: RawIssue[] = []): GraphLink[] {
  const links: GraphLink[] = [];
  const seen = new Set<string>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const byNum = new Map(nodes.map((n) => [n.issue, n]));
  const add = (a: GraphNode | undefined, b: GraphNode | undefined, kind: GraphLink['kind']) => {
    if (!a || !b || a === b) return;
    const k = [a.id, b.id].sort().join('|');
    if (seen.has(k)) return;
    seen.add(k);
    links.push({ source: a.id, target: b.id, kind });
  };
  for (const rule of cfg.links) {
    if (rule === 'body-references') {
      for (const n of nodes) {
        for (const ref of n.body.match(/#\d+|\b[A-Z]{2,5}-\d+\b/g) ?? []) {
          add(n, ref[0] === '#' ? byNum.get(+ref.slice(1)) : byId.get(ref), 'ref');
        }
      }
    } else if (rule === 'sub-issues') {
      for (const r of raws) if (r.parent) add(byNum.get(r.number), byNum.get(r.parent), 'parent');
    } else if (rule.startsWith('strand:')) {
      const d = rule.slice(7);
      const g = new Map<string, GraphNode[]>();
      nodes.forEach((n) => { const k = n.dim[d]; if (!g.has(k)) g.set(k, []); g.get(k)!.push(n); });
      for (const arr of g.values()) arr.forEach((n, i) => {
        if (i > 0) add(arr[i - 1], n, 'strand');
        if (i > 1 && i % 3 === 0) add(arr[0], n, 'strand');
      });
    }
  }
  return links;
}

export function buildGroups(cfg: RepoConfig, nodes: GraphNode[]): Group[] {
  const people = [...new Set(nodes.map((n) => n.who).filter(Boolean) as string[])].sort();
  return cfg.dimensions.map((d) => {
    const vals = [...new Set(nodes.map((n) => n.dim[d.id]))];
    let order: string[];
    if (d.from === 'status') order = cfg.statuses.map((s) => s.id);
    else if (d.order) order = [...d.order, ...vals.filter((v) => !d.order!.includes(v))];
    else if (d.from === 'assignee') order = [...people, 'unassigned'];
    else if (d.from === 'milestone') order = vals.sort((a, b) => Number(a === 'No milestone') - Number(b === 'No milestone') || a.localeCompare(b));
    else order = vals;
    order = order.filter((v) => vals.includes(v));
    const names: Record<string, string> = {};
    order.forEach((k) => {
      names[k] = d.from === 'status' ? cfg.statuses.find((s) => s.id === k)!.label
        : d.from === 'assignee' ? (k === 'unassigned' ? 'Unassigned' : '@' + k) : k;
    });
    return { id: d.id, label: d.label, order, names };
  });
}

export function buildGraph(cfg: RepoConfig, raws: RawIssue[]): Graph {
  validateConfig(cfg);
  const nodes = normalize(cfg, raws);
  return { config: cfg, nodes, links: buildLinks(cfg, nodes, raws), groups: buildGroups(cfg, nodes) };
}

export function validateConfig(cfg: RepoConfig): void {
  const errs: string[] = [];
  if (!cfg.statuses?.length) errs.push('statuses: at least one status is required');
  for (const s of ['backlog', 'merged'] as Stage[]) if (!cfg.statuses?.some((x) => x.stage === s)) errs.push(`statuses: one status must map to stage "${s}"`);
  if (!cfg.dimensions?.some((d) => d.from === 'status')) errs.push('dimensions: include a dimension with from "status"');
  const ids = new Set(cfg.dimensions?.map((d) => d.id));
  if (!ids.has(cfg.primary)) errs.push(`primary: "${cfg.primary}" is not a dimension id`);
  if (cfg.priority && !ids.has(cfg.priority)) errs.push(`priority: "${cfg.priority}" is not a dimension id`);
  cfg.filters?.forEach((f) => { if (!ids.has(f)) errs.push(`filters: "${f}" is not a dimension id`); });
  if (cfg.key?.pattern) { try { new RegExp(cfg.key.pattern); } catch { errs.push('key.pattern: not a valid regular expression'); } }
  if (errs.length) throw new Error('Invalid repo config:\n- ' + errs.join('\n- '));
}

/** Build a sensible default config for a repository nobody has configured yet. */
export function detectConfig(repo: string, raws: RawIssue[]): RepoConfig {
  const prefixes = new Map<string, number>();
  raws.forEach((r) => r.labels.forEach((l) => { const m = l.name.match(/^([a-z][a-z0-9-]*):/i); if (m) prefixes.set(m[1], (prefixes.get(m[1]) ?? 0) + 1); }));
  const ranked = [...prefixes.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p).filter((p) => p !== 'status');
  const hasProject = raws.some((r) => r.project_status);
  const keyed = raws.filter((r) => /^[A-Z]{2,5}-\d+:\s*/.test(r.title)).length > raws.length / 2;
  const statuses: StatusDef[] = hasProject
    ? projectStatuses(raws)
    : [
        { id: 'backlog', label: 'Backlog', stage: 'backlog', color: 'backlog', rule: 'default' },
        { id: 'progress', label: 'In progress', stage: 'progress', color: 'progress', rule: 'assigned, draft PR or label status:in-progress' },
        { id: 'pr', label: 'PR submitted', stage: 'pr', color: 'pr', rule: 'linked PR open' },
        { id: 'merged', label: 'Done', stage: 'merged', color: 'merged', rule: 'linked PR merged or issue closed' },
      ];
  const labelDims: DimensionDef[] = ranked.filter((p) => p !== 'priority').slice(0, 3).map((p) => ({ id: p, label: cap(p), from: `label:${p}` as const }));
  const priorityDim: DimensionDef[] = prefixes.has('priority') ? [{ id: 'priority', label: 'Priority', from: 'label:priority', order: guessPriorityOrder(raws) }] : [];
  const dimensions: DimensionDef[] = [
    { id: 'status', label: 'Status', from: 'status' },
    ...labelDims,
    { id: 'milestone', label: 'Milestone', from: 'milestone' },
    { id: 'assignee', label: 'Assignee', from: 'assignee' },
    ...priorityDim,
  ];
  const primary = labelDims[0]?.id ?? 'milestone';
  return {
    repo, name: repo.split('/')[1], itemNoun: keyed ? 'Feature' : 'Issue',
    key: { pattern: keyed ? '^([A-Z]{2,5}-\\d+):\\s*' : null },
    statusSource: hasProject ? 'project:Status' : 'derived',
    statuses, dimensions, primary, priority: priorityDim.length ? 'priority' : null,
    filters: [primary, 'milestone'].filter((v, i, a) => a.indexOf(v) === i),
    links: ['body-references', 'sub-issues', `strand:${primary}`],
  };
}

function projectStatuses(raws: RawIssue[]): StatusDef[] {
  const seen = [...new Set(raws.map((r) => r.project_status).filter(Boolean) as string[])];
  const stageOf = (s: string): Stage => /done|closed|shipped|released|merged/i.test(s) ? 'merged'
    : /review|qa|test|verify/i.test(s) ? 'pr' : /progress|doing|dev|active|started/i.test(s) ? 'progress' : 'backlog';
  const rank: Record<Stage, number> = { backlog: 0, progress: 1, pr: 2, merged: 3 };
  const colors: Record<Stage, string> = { backlog: 'backlog', progress: 'progress', pr: 'pr', merged: 'merged' };
  const list = seen.map((id) => ({ id, label: id, stage: stageOf(id), color: colors[stageOf(id)], rule: `project Status = ${id}` }))
    .sort((a, b) => rank[a.stage] - rank[b.stage]);
  const reviews = list.filter((s) => s.stage === 'pr');
  if (reviews.length > 1) reviews.slice(1).forEach((s) => (s.color = 'qa'));
  for (const st of ['backlog', 'merged'] as Stage[]) if (!list.some((s) => s.stage === st))
    list.splice(st === 'backlog' ? 0 : list.length, 0, { id: st === 'backlog' ? 'Todo' : 'Done', label: st === 'backlog' ? 'Todo' : 'Done', stage: st, color: st, rule: 'added' });
  return list;
}
function guessPriorityOrder(raws: RawIssue[]): string[] {
  const vals = [...new Set(raws.flatMap((r) => r.labels.map((l) => l.name)).filter((n) => n.startsWith('priority:')).map((n) => n.slice(9)))];
  const score = (v: string) => /^p?\d$/i.test(v) ? Number(v.replace(/\D/g, '')) : ({ critical: -1, urgent: -1, high: 0, medium: 1, med: 1, normal: 1, low: 2 } as Record<string, number>)[v.toLowerCase()] ?? 5;
  return vals.sort((a, b) => score(a) - score(b));
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/-/g, ' ');

/** Rank of an issue's priority value (0 = most urgent). */
export function prioRank(cfg: RepoConfig, n: GraphNode): number {
  const d = cfg.dimensions.find((x) => x.id === cfg.priority);
  if (!d?.order) return 1;
  const i = d.order.indexOf(n.dim[d.id]);
  return i < 0 ? d.order.length : i;
}

export interface Stats {
  loc: number; total: number; outstanding: number; topPriority: string | null; outstandingTop: number;
  tests: number; failing: number; openPRs: number; openPRsFailing: number; medianAge: number; over45: number;
  byStatus: { id: string; count: number }[]; aging: number[];
}
export function computeStats(g: Graph): Stats {
  const { nodes, config } = g;
  const open = nodes.filter((n) => n.stage !== 'merged');
  const ages = open.map((n) => n.age).sort((a, b) => a - b);
  const pd = config.dimensions.find((d) => d.id === config.priority);
  const top = pd?.order?.[0] ?? null;
  const B: [number, number][] = [[0, 7], [8, 14], [15, 30], [31, 45], [46, Infinity]];
  return {
    loc: sum(nodes.map((n) => n.loc)), total: nodes.length, outstanding: open.length, topPriority: top,
    outstandingTop: top ? open.filter((n) => n.dim[config.priority!] === top).length : 0,
    tests: sum(nodes.map((n) => n.tests)), failing: sum(nodes.map((n) => n.fail)),
    openPRs: nodes.filter((n) => n.stage === 'pr').length, openPRsFailing: nodes.filter((n) => n.stage === 'pr' && n.fail > 0).length,
    medianAge: ages.length ? ages[Math.floor(ages.length / 2)] : 0, over45: open.filter((n) => n.age > 45).length,
    byStatus: config.statuses.map((s) => ({ id: s.id, count: nodes.filter((n) => n.status === s.id).length })),
    aging: B.map(([a, b]) => open.filter((n) => n.age >= a && n.age <= b).length),
  };
}
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

export interface Completion {
  key: string;
  name: string;
  total: number;
  /** Count per stage. */
  stages: Record<Stage, number>;
  /** Merged share of the total, 0..1. */
  done: number;
}

/** Completion per value of a dimension (the primary one, usually module), in group order, plus an overall row. */
export function completionBy(g: Graph, dimId: string = g.config.primary): { overall: Completion; rows: Completion[] } {
  const grp = g.groups.find((x) => x.id === dimId);
  const tally = (key: string, name: string, ns: GraphNode[]): Completion => {
    const stages: Record<Stage, number> = { backlog: 0, progress: 0, pr: 0, merged: 0 };
    for (const n of ns) stages[n.stage]++;
    return { key, name, total: ns.length, stages, done: ns.length ? stages.merged / ns.length : 0 };
  };
  const rows = (grp?.order ?? []).map((k) => tally(k, grp!.names[k] ?? k, g.nodes.filter((n) => n.dim[dimId] === k)));
  return { overall: tally('*', 'Overall', g.nodes), rows };
}
