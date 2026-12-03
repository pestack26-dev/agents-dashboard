/**
 * Demo mode (MC_DEMO=1, or `npm run demo`): Mission Control with a made-up repository and no GitHub token.
 * It serves the sample backlog in demo/ and fakes just enough of the agent side (a running orchestrator, agents in
 * every state, an agent question) to try every screen. Send to Claude works in memory only: nothing leaves your
 * machine and nothing is saved.
 */
import type { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildGraph } from '../shared/adapter';
import { AGENT_STATES, QUEUED_LABEL, agentInfo, runSettingLabels, dispatchCheck, type AgentState, type OrchestratorStatus } from '../shared/agents';
import type { RawIssue, RepoConfig, RepoPayload } from '../shared/types';

export const DEMO_REPO = 'northwind/outfitters';

export function registerDemo(app: Hono, root: string) {
  const read = <T>(p: string): T => JSON.parse(readFileSync(resolve(root, p), 'utf8'));
  const config = read<RepoConfig>('demo/northwind.config.json');
  const issues = read<RawIssue[]>('demo/northwind.issues.json');
  const started = Date.now();
  const payload = (): RepoPayload => ({ config, issues, source: 'github', fetchedAt: new Date().toISOString() });
  const byNumber = (n: number) => issues.find((i) => i.number === n);
  const keyOf = (i: RawIssue) => i.title.split(':')[0];
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  // A couple of issues wait on others, so the blocked state shows too.
  const blockedBy: Record<number, number[]> = { [issues[issues.length - 1].number]: [issues[0].number], [issues[issues.length - 2].number]: [issues[1].number] };

  app.get('/api/health', (c) => c.json({ ok: true, github: true, demo: true }));
  app.get('/api/repos', (c) => c.json({ repos: [{ repo: DEMO_REPO, name: config.name }], github: true, demo: true }));
  app.get(`/api/repos/${DEMO_REPO}`, (c) => c.json(payload()));
  app.get(`/api/detect/${DEMO_REPO}`, (c) => c.json({ config, issueCount: issues.length }));

  app.get(`/api/repos/${DEMO_REPO}/issues/:number/readiness`, (c) => {
    const i = byNumber(Number(c.req.param('number')));
    if (!i) return c.json({ error: 'No such issue in the demo.' }, 404);
    const openBlockers = (blockedBy[i.number] ?? []).map((n) => byNumber(n)!).filter((b) => b.state === 'open').map((b) => ({ number: b.number, title: b.title }));
    const stage = buildGraph(config, issues).nodes.find((n) => n.issue === i.number)?.stage ?? 'backlog';
    const check = dispatchCheck({ ...i, openBlockers: openBlockers.map((b) => b.number), openSubIssues: 0 }, stage);
    return c.json({ number: i.number, title: i.title, openBlockers, openSubIssues: 0, check });
  });

  app.post(`/api/repos/${DEMO_REPO}/dispatch`, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { issues?: number[]; model?: unknown; effort?: unknown };
    const results = (body.issues ?? []).map((n) => {
      const i = byNumber(n);
      if (!i) return { issue: n, queued: false, reason: 'No such issue in the demo.' };
      for (const name of [QUEUED_LABEL, ...runSettingLabels(body)]) if (!i.labels.some((l) => l.name === name)) i.labels.push({ name });
      return { issue: n, queued: true, reason: 'Queued (demo: nothing is sent anywhere).' };
    });
    return c.json({ results });
  });

  app.get(`/api/repos/${DEMO_REPO}/issues/:number/agent`, (c) => {
    const i = byNumber(Number(c.req.param('number')));
    const a = i ? agentInfo(i.labels.map((l) => l.name)) : null;
    const entries = a?.name ? [
      { kind: 'log' as const, body: `agent-log: Plan for ${keyOf(i!)}: read the spec and the decisions log, write the tests first, then the change.`, at: ago(95) },
      { kind: 'log' as const, body: 'agent-log: Tests written and failing for the right reason; implementing now.', at: ago(40) },
    ] : [];
    const question = a?.state === 'needs-you'
      ? { kind: 'question' as const, body: 'agent-question: Should returns older than 30 days be refused, or allowed with a store-credit refund only?', at: ago(12) }
      : null;
    return c.json({ question, entries: question ? [...entries, question] : entries });
  });
  app.post(`/api/repos/${DEMO_REPO}/issues/:number/reply`, (c) => c.json({ ok: true }));

  app.get(`/api/repos/${DEMO_REPO}/orchestrator`, (c) => {
    const agents = issues.flatMap((i) => {
      const a = agentInfo(i.labels.map((l) => l.name));
      if (!a.name || !a.state || !(a.state in AGENT_STATES)) return [];
      return [{ issue: i.number, key: keyOf(i), name: a.name, state: a.state as AgentState, round: a.state === 'fixing' ? 2 : 1, pr: i.pull_request?.number ?? null, since: ago(30 + (i.number % 7) * 9) }];
    });
    const queue = issues.filter((i) => i.labels.some((l) => l.name === QUEUED_LABEL)).map((i) => ({ issue: i.number, key: keyOf(i), waitingOn: blockedBy[i.number] ?? [] }));
    const status: OrchestratorStatus = {
      host: 'demo-host', at: new Date(Math.max(started, Date.now() - 20_000)).toISOString(), intervalSeconds: 60, maxParallel: config.agents?.maxParallel ?? 4,
      agents, queue,
      log: [
        { at: ago(3), issue: agents[0]?.issue ?? null, msg: 'author pushed a fix; three fresh reviewers started' },
        { at: ago(18), issue: queue[0]?.issue ?? null, msg: 'queued: waiting for a free agent slot' },
        { at: ago(41), issue: null, msg: 'orchestrator started (demo)' },
      ],
    };
    return c.json({ status, online: true });
  });
}
