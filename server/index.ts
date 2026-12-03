import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { basicAuth } from 'hono/basic-auth';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildGraph, detectConfig, validateConfig } from '../shared/adapter';
import { QUEUED_LABEL, STATUS_LABEL, agentThread, runSettingLabels, decodeStatus, dispatchCheck, isOnline, mergeStatuses, type OrchestratorStatus } from '../shared/agents';
import type { RepoConfig, RepoPayload, RepoSummary } from '../shared/types';
import { registerDemo } from './demo';
import { GitHubError, addComment, addLabels, fetchComments, fetchIssues, fetchReadiness, fetchRepoConfig, fetchStatusBodies } from './github';

const ROOT = resolve(import.meta.dirname, '..');
const readJSON = <T>(p: string): T => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));
loadDotEnv();

let TOKEN = process.env.GITHUB_TOKEN?.trim() || '';
let PASSWORD = process.env.MC_PASSWORD?.trim() || '';
/** In AWS the token and site password come from one Secrets Manager secret, read once on first request. */
const SECRET_ID = process.env.MC_SECRET_ID?.trim() || '';
let secrets: Promise<void> | null = null;
const loadSecrets = () => (secrets ??= readSecret().catch((e) => { secrets = null; throw e; }));
const CONFIGURED = (process.env.MC_REPOS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const CACHE_MS = Number(process.env.MC_CACHE_SECONDS ?? 60) * 1000;
const cache = new Map<string, { at: number; payload: RepoPayload }>();
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

const app = new Hono();

/** Public liveness check, before sign-in: the deploy workflow's smoke test reads the commit it shipped. */
const COMMIT = process.env.APP_COMMIT?.trim() || 'dev';
app.get('/healthz', (c) => c.json({ ok: true, commit: COMMIT }));

app.use('*', async (c, next) => {
  if (SECRET_ID) {
    try {
      await loadSecrets();
    } catch (e) {
      console.error(`Could not read secret ${SECRET_ID}: ${e instanceof Error ? e.message : e}`);
      return c.text('Service is not configured.', 503);
    }
    // A deployment that reads private repositories must never be served without a password.
    if (!PASSWORD) return c.text('Service is not configured.', 503);
  }
  if (!PASSWORD) return next();
  return basicAuth({ username: process.env.MC_USER?.trim() || 'mission', password: PASSWORD, realm: 'Mission Control' })(c, next);
});

/** Demo mode: a sample repository served from demo/, no GitHub token needed (npm run demo). Its routes win. */
if (process.env.MC_DEMO === '1') { registerDemo(app, ROOT); console.log('Demo mode: serving the sample repository in demo/.'); }

app.get('/api/health', (c) => c.json({ ok: true, github: !!TOKEN }));

app.get('/api/repos', (c) => {
  const list: RepoSummary[] = TOKEN ? CONFIGURED.map((repo) => ({ repo, name: repo.split('/')[1] })) : [];
  return c.json({ repos: list, github: !!TOKEN });
});

app.get('/api/repos/:owner/:name', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  if (!REPO_RE.test(repo)) return c.json({ error: 'Use owner/name.' }, 400);
  try {
    return c.json(await loadRepo(repo, c.req.query('fresh') === '1'));
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Suggest a config for any repo (used by the setup view). */
app.get('/api/detect/:owner/:name', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  if (!REPO_RE.test(repo)) return c.json({ error: 'Use owner/name.' }, 400);
  try {
    if (!TOKEN) return c.json({ error: 'Set GITHUB_TOKEN on the server to read this repository.' }, 401);
    const issues = await fetchIssues(TOKEN, repo);
    return c.json({ config: detectConfig(repo, issues), issueCount: issues.length });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/* ---------- Send to Claude ---------- */

/** Whether one issue can go to an agent now: its open blockers and sub-issues, read live from GitHub. */
app.get('/api/repos/:owner/:name/issues/:number/readiness', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  const number = Number(c.req.param('number'));
  if (!REPO_RE.test(repo) || !Number.isInteger(number)) return c.json({ error: 'Bad request.' }, 400);
  try {
    if (!TOKEN) return c.json({ error: 'Set GITHUB_TOKEN on the server.' }, 401);
    const [payload, r] = await Promise.all([loadRepo(repo), fetchReadiness(TOKEN, repo, number)]);
    const stage = stageOf(payload, number);
    return c.json({ ...r, check: dispatchCheck({ ...r, openBlockers: r.openBlockers.map((b) => b.number) }, stage) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Queue issues for the orchestrator: label mc:queued plus an agent-request comment on each. */
app.post('/api/repos/:owner/:name/dispatch', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  // JSON only: a cross-site form can't send this content type without a CORS preflight, which we never allow.
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'Send JSON.' }, 415);
  const body = (await c.req.json().catch(() => ({}))) as { issues?: unknown; note?: unknown; model?: unknown; effort?: unknown };
  // Optional per-issue model and effort, sent as mc:model:* / mc:effort:* labels; anything not recognised is dropped.
  const own = runSettingLabels(body);
  const issues = Array.isArray(body.issues) ? [...new Set(body.issues.filter((n): n is number => Number.isInteger(n) && (n as number) > 0))] : [];
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : '';
  if (!REPO_RE.test(repo) || !issues.length || issues.length > 25) return c.json({ error: 'Send between 1 and 25 issue numbers.' }, 400);
  try {
    if (!TOKEN) return c.json({ error: 'Set GITHUB_TOKEN on the server.' }, 401);
    const payload = await loadRepo(repo);
    if (!payload.config.agents?.dispatch) return c.json({ error: 'Send to Claude is off for this repository. Add "agents": { "dispatch": true } to its .github/control-center.json.' }, 403);
    const results = [];
    for (const n of issues) {
      const r = await fetchReadiness(TOKEN, repo, n);
      const blockers = r.openBlockers.map((b) => b.number);
      const check = dispatchCheck({ ...r, openBlockers: blockers }, stageOf(payload, n));
      if (!check.ok) { results.push({ issue: n, queued: false, reason: check.reason }); continue; }
      await addLabels(TOKEN, repo, n, [QUEUED_LABEL, ...own]);
      await addComment(TOKEN, repo, n, [
        `agent-request: mission-control (queued ${new Date().toISOString()})`,
        '',
        blockers.length ? `The orchestrator starts this once ${blockers.map((b) => '#' + b).join(', ')} ${blockers.length > 1 ? 'are' : 'is'} closed.` : 'Ready: the orchestrator starts it when an agent slot is free.',
        ...(note ? ['', '**Note for the agent:**', '', ...note.split('\n').map((l) => '> ' + l)] : []),
      ].join('\n'));
      results.push({ issue: n, queued: true, reason: check.reason });
    }
    cache.delete(repo);
    return c.json({ results });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** The agent's worklog and open question on an issue, with the maintainer's replies. */
app.get('/api/repos/:owner/:name/issues/:number/agent', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  const number = Number(c.req.param('number'));
  if (!REPO_RE.test(repo) || !Number.isInteger(number)) return c.json({ error: 'Bad request.' }, 400);
  try {
    if (!TOKEN) return c.json({ error: 'Set GITHUB_TOKEN on the server.' }, 401);
    const t = agentThread(await fetchComments(TOKEN, repo, number));
    return c.json({ question: t.question, entries: t.entries.slice(-15) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** The maintainer answers the agent: a plain comment on the issue, which the orchestrator passes to the agent and records as a decision. */
app.post('/api/repos/:owner/:name/issues/:number/reply', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  const number = Number(c.req.param('number'));
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'Send JSON.' }, 415);
  const body = (await c.req.json().catch(() => ({}))) as { body?: unknown };
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || !text || text.length > 8_000) return c.json({ error: 'Write an answer (up to 8,000 characters).' }, 400);
  if (/^agent-[a-z]+:/.test(text) || text.includes('<!-- mc -->')) return c.json({ error: "Answers can't start with an agent- prefix." }, 400);
  try {
    if (!TOKEN) return c.json({ error: 'Set GITHUB_TOKEN on the server.' }, 401);
    const payload = await loadRepo(repo);
    if (!payload.config.agents?.dispatch) return c.json({ error: 'Agents are off for this repository.' }, 403);
    await addComment(TOKEN, repo, number, text);
    return c.json({ ok: true });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** The orchestrators' latest heartbeats (agents, queue, recent log), merged over every host. */
app.get('/api/repos/:owner/:name/orchestrator', async (c) => {
  const repo = `${c.req.param('owner')}/${c.req.param('name')}`;
  if (!REPO_RE.test(repo)) return c.json({ error: 'Use owner/name.' }, 400);
  try {
    if (!TOKEN) return c.json({ status: null, online: false });
    // One heartbeat issue per host (a laptop, a cloud VM, ...), shown as one pool.
    const all = (await fetchStatusBodies(TOKEN, repo, STATUS_LABEL)).map(decodeStatus).filter((s): s is OrchestratorStatus => !!s);
    return c.json({ status: mergeStatuses(all), online: all.some((s) => isOnline(s)) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

if (process.env.NODE_ENV === 'production') {
  app.use('/*', serveStatic({ root: resolve(ROOT, 'dist') }));
  app.get('*', serveStatic({ path: resolve(ROOT, 'dist/index.html') }));
}

async function loadRepo(repo: string, fresh = false): Promise<RepoPayload> {
  const hit = cache.get(repo);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.payload;
  if (!TOKEN) throw new GitHubError('Set GITHUB_TOKEN on the server to read this repository.', 401);
  const fromRepo = (await fetchRepoConfig(TOKEN, repo)) as RepoConfig | null;
  const base = fromRepo ?? localConfig(repo);
  const field = base?.statusSource?.startsWith('project:') ? base.statusSource.slice(8) : 'Status';
  const issues = await fetchIssues(TOKEN, repo, field);
  const config = base ? { ...base, repo } : detectConfig(repo, issues);
  const payload: RepoPayload = { config, issues, source: 'github', fetchedAt: new Date().toISOString() };
  validateConfig(payload.config);
  cache.set(repo, { at: Date.now(), payload });
  return payload;
}

function stageOf(p: RepoPayload, n: number): string {
  return buildGraph(p.config, p.issues).nodes.find((x) => x.issue === n)?.stage ?? 'backlog';
}

function localConfig(repo: string): RepoConfig | null {
  const p = `configs/${repo.replace('/', '__')}.json`;
  return existsSync(resolve(ROOT, p)) ? readJSON<RepoConfig>(p) : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function errorResponse(c: any, e: unknown) {
  if (e instanceof GitHubError) return c.json({ error: e.message }, e.status >= 400 && e.status < 600 ? e.status : 502);
  const msg = e instanceof Error ? e.message : String(e);
  console.error(msg);
  return c.json({ error: msg }, msg.startsWith('Invalid repo config') ? 422 : 500);
}

async function readSecret() {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: SECRET_ID }));
  const v = JSON.parse(out.SecretString ?? '{}') as { GITHUB_TOKEN?: string; MC_PASSWORD?: string };
  TOKEN = v.GITHUB_TOKEN?.trim() || '';
  PASSWORD = v.MC_PASSWORD?.trim() || '';
}

function loadDotEnv() {
  const p = resolve(ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

// Lambda Web Functions pass the address to bind as host:port.
const bind = process.env.AWS_LAMBDA_HTTP_ENDPOINT?.match(/^(.*):(\d+)$/);
const port = bind ? Number(bind[2]) : Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port, ...(bind ? { hostname: bind[1] } : {}) }, () => console.log(`Mission Control API on http://localhost:${port}${TOKEN ? '' : ' (no GITHUB_TOKEN: no repositories can be read)'}`));
