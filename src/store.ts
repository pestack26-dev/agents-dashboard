import { create } from 'zustand';
import { buildGraph } from '../shared/adapter';
import type { Graph, GraphNode, RepoPayload, RepoSummary, Stage } from '../shared/types';
import { api } from './api';
import { AGENT_STATES, type OrchestratorStatus } from '../shared/agents';

export interface FeedItem { id: string; status: string; msg: string; at: number }

interface State {
  repos: RepoSummary[];
  githubEnabled: boolean;
  repo: string | null;
  graph: Graph | null;
  source: RepoPayload['source'] | null;
  loading: boolean;
  error: string | null;
  version: number;
  groupBy: string;
  selected: string | null;
  hovered: string | null;
  query: string;
  filters: Record<string, string>;
  panes: { left: boolean; right: boolean };
  setupOpen: boolean;
  /** The issue finder popup: blocked issues, or every issue by title. */
  finder: null | 'blocked' | 'all';
  feed: FeedItem[];
  lastEvent: { id: string; at: number } | null;
  /** Nodes picked for the dispatch dock (shift-click or Add to batch). */
  picked: string[];
  /** Nodes just sent to Claude (id → when), so their robot shows before GitHub's labels catch up. */
  sent: Record<string, number>;
  /** How agents are drawn on the graph: the robot (default) or the hero squad. Saved per browser. */
  agentLook: 'robot' | 'heroes';
  /** Poll the orchestrator often until then (after Send to Claude). */
  orchWatchUntil: number;
  markSent(ids: string[]): void;
  orch: { status: OrchestratorStatus | null; online: boolean } | null;
  togglePick(id: string): void;
  loadOrch(): Promise<void>;
  init(): Promise<void>;
  loadRepo(repo: string, opts?: { refresh?: boolean }): Promise<void>;
  set(p: Partial<State>): void;
  select(id: string | null): void;
  togglePane(side: 'left' | 'right', open?: boolean): void;
  pushEvent(n: GraphNode, msg: string): void;
  /** Agent issues that just completed: their robot dances, polishes, rockets off, then fireworks (graph/Celebration.tsx). */
  celebrations: { id: string; at: number; agent: string }[];
  celebrate(id: string, agent: string): void;
}

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

/** Dance 30 s, polish 5 s, rocket off ~2.5 s, fireworks 5 s. */
export const CELEBRATION_MS = 42_500;

export const useMC = create<State>((set, get) => ({
  repos: [], githubEnabled: false, repo: null, graph: null, source: null, loading: true, error: null, version: 0,
  groupBy: 'status', selected: null, hovered: null, query: '', filters: {},
  panes: { left: store.get('pane-left') !== '0', right: store.get('pane-right') !== '0' },
  agentLook: store.get('agent-look') === 'heroes' ? 'heroes' : 'robot',
  celebrations: [],
  setupOpen: false, finder: null, feed: [], lastEvent: null, picked: [], orch: null, sent: {}, orchWatchUntil: 0,

  async init() {
    try {
      const { repos, github } = await api.repos();
      set({ repos, githubEnabled: github });
      const saved = store.get('repo');
      const start = repos.find((r) => r.repo === saved)?.repo ?? repos[0]?.repo;
      if (start) await get().loadRepo(start);
      else set({ loading: false, error: github ? 'No repositories configured. Set MC_REPOS on the server.' : 'The server has no GitHub token, so no repositories can be read.' });
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  async loadRepo(repo, opts = {}) {
    const prev = get().graph;
    if (!opts.refresh) set({ loading: true, error: null });
    try {
      const p = await api.repo(repo, opts.refresh);
      const graph = buildGraph(p.config, p.issues);
      if (opts.refresh && prev && prev.config.repo === repo) {
        // Compare each issue with itself by issue number: a key like ABC-2 can be reused by several issues
        // (an old closed one and a new open one), and matching by key made the closed one look newly done every poll.
        // Report what changed since the last poll as live events.
        const old = new Map(prev.nodes.map((n) => [n.issue, n.status]));
        for (const n of graph.nodes) {
          const was = old.get(n.issue);
          if (was && was !== n.status) get().pushEvent(n, `${n.id} ${n.title} moved to ${graph.config.statuses.find((s) => s.id === n.status)?.label}`);
        }
        // An agent's issue reached done: celebrate it.
        const oldNode = new Map(prev.nodes.map((n) => [n.issue, n]));
        for (const n of graph.nodes) {
          const was = oldNode.get(n.issue);
          const agent = n.agent.name ?? was?.agent.name;
          if (was && was.stage !== 'merged' && n.stage === 'merged' && agent) get().celebrate(n.id, agent);
        }
        const oldAgent = new Map(prev.nodes.map((n) => [n.issue, n.agent.state]));
        for (const n of graph.nodes) {
          const was = oldAgent.get(n.issue);
          if (n.agent.state && was !== undefined && was !== n.agent.state) get().pushEvent(n, `${n.id} agent ${n.agent.name ?? ''}: ${AGENT_STATES[n.agent.state].label}`);
        }
        const live = new Set(graph.nodes.filter((n) => n.stage === 'backlog' && !n.agent.queued && !n.agent.name).map((n) => n.id));
        set({ picked: get().picked.filter((id) => live.has(id)) });
        set({ graph, source: p.source, version: get().version + 1 });
        return;
      }
      store.set('repo', repo);
      const seeded: FeedItem[] = graph.nodes.filter((n) => n.stage !== 'backlog').sort((a, b) => a.age - b.age).slice(0, 6)
        .map((n, i) => ({ id: n.id, status: n.status, msg: describe(n, n.stage), at: Date.now() - (14 + i * 37) * 60_000 }));
      set({
        repo, graph, source: p.source, loading: false, error: null, version: get().version + 1,
        groupBy: 'status', selected: null, hovered: null, query: '', filters: {}, feed: seeded, lastEvent: null,
        picked: [], orch: null, sent: {},
      });
      void get().loadOrch();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  set: (p) => set(p),
  markSent: (ids) => {
    const g = get().graph; const now = Date.now();
    set((s) => ({ sent: { ...s.sent, ...Object.fromEntries(ids.map((id) => [id, now])) } }));
    for (const id of ids) { const n = g?.nodes.find((x) => x.id === id); if (n) get().pushEvent(n, `${n.id} ${n.title} sent to Claude`); }
    // Watch the orchestrator closely for a few minutes so the new agent shows up as soon as it's picked up.
    set({ orchWatchUntil: now + 5 * 60_000 });
    void get().loadOrch();
  },
  togglePick: (id) => set((s) => ({ picked: s.picked.includes(id) ? s.picked.filter((x) => x !== id) : [...s.picked, id].slice(-25) })),
  async loadOrch() {
    const repo = get().repo;
    if (!repo || !get().graph?.config.agents?.dispatch) return set({ orch: null });
    try { const o = await api.orchestrator(repo); if (get().repo === repo) set({ orch: o }); } catch { /* keep the last one */ }
  },
  select: (id) => set((s) => ({ selected: id, panes: id ? { ...s.panes, right: true } : s.panes })),
  togglePane: (side, open) => set((s) => {
    const v = open ?? !s.panes[side];
    store.set('pane-' + side, v ? '1' : '0');
    return { panes: { ...s.panes, [side]: v } };
  }),
  celebrate: (id, agent) => {
    if (get().celebrations.some((c) => c.id === id)) return;
    const at = Date.now();
    set((s) => ({ celebrations: [...s.celebrations, { id, at, agent }] }));
    setTimeout(() => set((s) => ({ celebrations: s.celebrations.filter((c) => !(c.id === id && c.at === at)) })), CELEBRATION_MS + 500);
  },
  pushEvent: (n, msg) => set((s) => ({ feed: [{ id: n.id, status: n.status, msg, at: Date.now() }, ...s.feed].slice(0, 30), lastEvent: { id: n.id, at: Date.now() } })),
}));

export function describe(n: GraphNode, stage: Stage, label?: string): string {
  if (stage === 'progress') return `@${n.who ?? 'someone'} is working on ${n.id} ${n.title}`;
  if (stage === 'pr') return label && label !== 'PR submitted' && label !== 'In review' ? `${n.id} ${n.title} moved to ${label}` : `PR #${n.pr} opened for ${n.id} ${n.title}`;
  if (stage === 'merged') return `PR #${n.pr ?? '?'} merged · ${n.id} ${n.title}`;
  return `${n.id} ${n.title} added to backlog`;
}

/** The node list after search and filters, as a Set of ids (null = no filtering). */
export function visibleIds(s: Pick<State, 'graph' | 'query' | 'filters'>): Set<string> | null {
  const { graph, query, filters } = s;
  if (!graph) return null;
  const active = Object.entries(filters).filter(([, v]) => v);
  if (!query && !active.length) return null;
  const q = query.toLowerCase().replace(/^#/, '');
  return new Set(graph.nodes.filter((n) => active.every(([k, v]) => n.dim[k] === v)
    && (!q || `${n.id} ${n.title} ${n.text} ${n.issue} ${n.pr ?? ''} ${n.who ?? ''} ${n.labels.join(' ')}`.toLowerCase().includes(q))).map((n) => n.id));
}
