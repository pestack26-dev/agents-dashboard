/**
 * Mission Control orchestrator: runs on a machine next to the repository checkout (a laptop, or an agent host).
 *
 *   npm run orchestrator -- --repo acme/shop --checkout ~/Code/shop [--host dev-mac] [--max-parallel 3]
 *
 * Several hosts (a laptop and a cloud VM, say) can run it for the same repo: they share one queue,
 * the repo's start command (its claim) decides who takes an issue, and each host has its own heartbeat issue.
 *
 * Every check (default 60 s) it:
 *  1. reads issues the maintainer queued from Mission Control (label mc:queued) and holds each one until every
 *     "blocked by" issue is closed and it has no open sub-issues;
 *  2. starts unblocked issues while agent slots are free, using the repo's own start command
 *     (worktree, branch, claim) and a headless Claude Code agent;
 *  3. watches every agent: stalls, crashes, a finish without a PR;
 *  4. gives every new PR head commit three fresh adversarial reviewers (product spec, UI against
 *     the design, code), posts their verdicts, and sends blocking findings and CI failures back to
 *     the author for up to maxFixRounds rounds before handing the issue to the maintainer;
 *  5. publishes a heartbeat to this host's mc:orchestrator issue, which Mission Control shows.
 *
 * It only talks to GitHub through the `gh` CLI you are signed in with, and never merges anything.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGENT_STATES, Owner, Owners, QUEUED_LABEL, REPAIR_LABEL, REVIEW_KINDS, STATUS_LABEL, decodeStatus, encodeStatus, issueRunSettings, owner, owners, setOwnerName,
  type AgentState, type AgentsConfig, type OrchestratorStatus, type ReviewKind,
} from '../shared/agents';
import { BUSY, requestNote, behindPrs, freeSlots, DEFAULT_BUDGET, LIMIT_RESUME_PROMPT, failingChecks, rankRepairs, repairTurn, nextInterval, overBudget, lostClaim, noWorktreeSlot, nextRank, fastLane, givesUpLock, usageLimit, openQuestion, ownStatusIssue, withEffort, withModel, authorArgs, parseResult, parseSessionId, parseStartOutput, parseVerdict, pickStarts, checkBuckets, closingPr, codeChanged, inSystemService, prCi, restPr, type RestPull, step, wantsRestart, startsCommand, type Action, type Observation, type Run } from './plan';
import { MC_MARK, appendDecisions, contextPack, isHuman, parseDecisions, scribePrompt, type Comment, type Decision, type DecisionInput } from './context';
import { DEFAULT_REVIEWERS, REVIEWER_DENY, REVIEWER_TOOLS, authorPrompt, reviewComment, reviewerPrompt } from './reviewers';
import { autoMergeProtect, FLAKY_LABEL, checksPending, requiredRuns, HOLD_LABEL, MAIN_FIX_LABEL, flakyIssueBody, mainFixPrompt, mainFixResumePrompt, mainFixStep, losesMainFixLock, mergeCheck, recordFlakes, type Flake, type MainFix } from './autopilot';

const run$ = promisify(execFile);

/* ---------- options ---------- */
const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def; };
const REPO = opt('repo');
const CHECKOUT = resolve((opt('checkout', process.cwd()) as string).replace(/^~(?=\/|$)/, homedir()));
const INTERVAL = Number(opt('interval', '60'));
const ONCE = argv.includes('--once');
/** This orchestrator's own checkout (Mission Control's repo), and whether a supervisor restarts it when it exits: systemd sets
 * INVOCATION_ID (a cloud agent host's systemd service, say, whose start updates both checkouts to main). */
const SELF = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUPERVISED = !!process.env.INVOCATION_ID || argv.includes('--self-update') || underSystemService();
/** This process or one of its ancestors (the service's root wrapper, before `su agent`) runs in a systemd service. */
function underSystemService(): boolean {
  let pid: string = 'self';
  for (let i = 0; i < 8 && pid !== '0'; i++) {
    try {
      if (inSystemService(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))) return true;
      pid = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[1];
      if (pid === '1') return false;
    } catch { return false; }
  }
  return false;
}
let startedSha = '';
/** While nothing changes, checks slow down from --interval to this, so an idle host makes few GitHub calls. */
const MAX_INTERVAL = Math.max(INTERVAL, Number(opt('max-interval', '300')));
/** Seconds until the next check, and whether the last check found anything new. */
let wait = INTERVAL;
let changed = true;
/** This host's name in its heartbeat issue and in Mission Control. */
const HOST = opt('host', hostname().replace(/\.local$/, '')) as string;
/** Overrides the repo's agents.maxParallel on this host only. */
const MAX_PARALLEL = opt('max-parallel') ? Number(opt('max-parallel')) : undefined;
if (!REPO || !/^[\w.-]+\/[\w.-]+$/.test(REPO) || (MAX_PARALLEL !== undefined && !(MAX_PARALLEL >= 0))) {
  console.error('Usage: npm run orchestrator -- --repo owner/name [--checkout path] [--host name] [--max-parallel n] [--interval 60] [--max-interval 300] [--once]'); process.exit(1);
}

const HOME = join(homedir(), '.mission-control', REPO.replace('/', '__'));
const LOGS = join(HOME, 'logs');
const STATE_FILE = join(HOME, 'state.json');
mkdirSync(LOGS, { recursive: true });

/**
 * The repo's agent settings, from origin/main rather than whatever branch the main checkout happens to be on:
 * an older feature branch there would otherwise silently drop claudeArgs (and with it every allowed tool).
 */
let configWarned = '';
function readAgentsConfig(): AgentsConfig | undefined {
  const parse = (txt: string) => (JSON.parse(txt) as { agents?: AgentsConfig }).agents;
  try {
    execFileSync('git', ['-C', CHECKOUT, 'fetch', '-q', 'origin', 'main'], { stdio: 'ignore', timeout: 30_000 });
  } catch { /* offline: use the last fetched origin/main */ }
  try {
    const a = parse(execFileSync('git', ['-C', CHECKOUT, 'show', 'origin/main:.github/control-center.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    if (a) return a;
  } catch { /* no origin/main or no config there: fall back to the working tree */ }
  const p = join(CHECKOUT, '.github/control-center.json');
  const a = existsSync(p) ? parse(readFileSync(p, 'utf8')) : undefined;
  const why = !a ? 'no "agents" block in .github/control-center.json' : !a.claudeArgs ? 'no agents.claudeArgs in .github/control-center.json' : '';
  if (why && why !== configWarned) { configWarned = why; console.warn(`[orchestrator] ${why} (origin/main or ${CHECKOUT}); agents run with only --permission-mode acceptEdits and no allowed commands.`); }
  return a;
}

/** The repo's own scripts/agent/start.sh, or Mission Control's template when the repo has none. */
function defaultStart(): string {
  return existsSync(join(CHECKOUT, 'scripts/agent/start.sh')) ? 'scripts/agent/start.sh {n}' : `'${join(SELF, 'templates/agent/start.sh')}' {n}`;
}

function loadConfig(): Required<Pick<AgentsConfig, 'maxParallel' | 'start' | 'claudeArgs' | 'maxFixRounds' | 'stallMinutes' | 'decisionsFile' | 'effort'>> & AgentsConfig {
  const a = readAgentsConfig() ?? { dispatch: true };
  setOwnerName(a.ownerName);
  const c = { maxParallel: 3, start: defaultStart(), claudeArgs: ['--permission-mode', 'acceptEdits'], maxFixRounds: 2, stallMinutes: 30, decisionsFile: 'docs/product/decisions.md', effort: 'high', ...a };
  // Every author run gets the effort level (default high) and the model, if set, unless claudeArgs already sets them.
  return { ...c, claudeArgs: withModel(withEffort(c.claudeArgs, c.effort), c.model), ...(MAX_PARALLEL !== undefined ? { maxParallel: MAX_PARALLEL } : {}) };
}

/* ---------- state ---------- */
interface State {
  runs: Run[]; log: OrchestratorStatus['log']; statusIssue: number | null; lastStatus: string; lastStatusAt: number; blockedNoted: Record<number, string>;
  /** Newest comment id seen per issue/PR, so each of the maintainer's comments is handled once. */
  seen: Record<string, number>;
  /** The maintainer's comments waiting for the scribe, the scribe run, and the open decisions PR with its rows. */
  decisionInputs: DecisionInput[]; scribe: { pid: number | null; log: string; inputs: DecisionInput[] } | null;
  decisionsPR: number | null; pendingRows: string[];
  /** Decisions the scribe wrote that couldn't be committed yet: retried a few times without running the scribe again. */
  unrecorded: { ds: Decision[]; inputs: DecisionInput[]; tries: number; next: number } | null;
  /** Claude's plan limit was hit: start nothing new until then (ms). */
  pausedUntil?: number;
  /** Scribe runs in a row that gave no usable answer, and when it may run again (ms). */
  scribeTries?: number; scribeNext?: number;
  /** When this host started its recent Claude runs (ms), for the hourly railguard. */
  launches?: number[];
  /** Why the repair queue holds or who it lets through, as last noted. */
  repairWhy?: string;
  /** The autopilot: this host's main fixer, when it first saw the default branch red, recent flakes, and when each flaky check was last reported. */
  mainFix?: MainFix | null;
  mainRedSince?: number | null;
  mainFixWhy?: string;
  flakes?: Flake[];
  flakyReported?: Record<string, number>;
  /** The last PR this host merged, so a red default branch right after it is pointed out once. */
  lastMerge?: { pr: number; issue: number; sha: string; at: number; flagged?: boolean };
  /** The orchestrator commit on main this host last restarted itself for. */
  restartedFor?: string;
  /** The maintainer put starts on hold ("hold" on the heartbeat issue): queued issues wait until "resume". */
  holdStarts?: boolean;
}
const FRESH: State = { runs: [], log: [], statusIssue: null, lastStatus: '', lastStatusAt: 0, blockedNoted: {}, seen: {}, decisionInputs: [], scribe: null, decisionsPR: null, pendingRows: [], unrecorded: null };
const load = (): State => dropOwnComments(existsSync(STATE_FILE) ? { ...FRESH, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) } : { ...FRESH });
/** Queued "maintainer comments" that are really the orchestrator's own (queued before verdicts carried the marker): the
 * scribe would pay for a run per 20 of them, and the author would be resumed with them. Drop them. */
function dropOwnComments(s: State): State {
  s.decisionInputs = s.decisionInputs.filter((i) => isHuman({ body: i.body }));
  if (s.scribe) s.scribe.inputs = s.scribe.inputs.filter((i) => isHuman({ body: i.body }));
  for (const r of s.runs) if (r.peNotes) r.peNotes = r.peNotes.filter((b) => isHuman({ body: b }));
  return s;
}
const pausedNow = (s: State) => (s.pausedUntil ?? 0) > Date.now();
function pause(s: State, until: number, what: string) {
  if (until <= (s.pausedUntil ?? 0)) return;
  s.pausedUntil = until;
  note(s, null, `Claude's usage limit stopped ${what}. Pausing until ${new Date(until).toISOString().slice(11, 16)} UTC; then reviews rerun and agents carry on.`);
}
/**
 * Railguard before every Claude run. Over an issue's budget, the issue stops at "needs you" until the maintainer replies by
 * hand; over the host's hourly budget, the host pauses. Returns true when the run may start, and counts it.
 */
async function allow(s: State, cfg: ReturnType<typeof loadConfig>, r: Run | null, kind: 'author' | 'review' | 'other', cost = 1, sha: string | null = null): Promise<boolean> {
  const now = Date.now();
  s.launches = (s.launches ?? []).filter((t) => t > now - 3_600_000);
  const stop = overBudget(r, kind, cost, sha, s.launches, { ...DEFAULT_BUDGET, ...cfg.budget }, now);
  if (stop?.scope === 'host') { pause(s, stop.until ?? now + 15 * 60_000, `new runs: ${stop.why}`); return false; }
  if (stop && r) {
    r.halted = stop.why;
    await setState(s, r, 'needs-you', `Stopped by the loop railguard: ${stop.why}. Nothing more runs on this issue until you reply here by hand; your reply resets its budget.`);
    return false;
  }
  for (let i = 0; i < cost; i++) s.launches.push(now);
  if (r) { r.runs = (r.runs ?? 0) + cost; if (kind === 'review' && sha) (r.reviewRounds ??= {})[sha] = (r.reviewRounds[sha] ?? 0) + 1; }
  return true;
}
const save = (s: State) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
function note(s: State, issue: number | null, msg: string) {
  s.log.unshift({ at: new Date().toISOString(), issue, msg });
  s.log = s.log.slice(0, 40);
  console.log(`${new Date().toLocaleTimeString()} ${issue ? '#' + issue + ' ' : ''}${msg}`);
}

/**
 * Claude Code ignores a folder's allowed commands until someone has accepted its trust prompt once, so
 * unattended agents in an untrusted checkout get every git, gh and make command refused.
 */
function untrustedCheckout(): boolean {
  try {
    const j = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    return !j.projects?.[CHECKOUT]?.hasTrustDialogAccepted;
  } catch { return false; } // no file or an unknown format: don't block, the agents will say what was refused
}
const TRUST_HELP = `Claude Code doesn't trust ${CHECKOUT} yet, so agents there can't run git, gh or make. Run \`claude\` in that folder once and accept the trust prompt.`;

/* ---------- GitHub through gh ---------- */
async function gh(args: string[], input?: string): Promise<string> {
  const child = run$('gh', args, { cwd: CHECKOUT, maxBuffer: 32 * 1024 * 1024 });
  if (input !== undefined) { child.child.stdin?.end(input); }
  try {
    return (await child).stdout;
  } catch (e) {
    // execFile's message is only "Command failed: <command>"; gh says why on stderr (rate limit, auth, a 5xx), so keep it.
    const err = e as Error & { stderr?: string };
    const why = err.stderr?.trim().split('\n').slice(-2).join(' ');
    if (why) err.message = `${err.message.split('\n')[0]}: ${why.slice(0, 300)}`;
    throw err;
  }
}
const api = async <T>(path: string, ...extra: string[]): Promise<T> => JSON.parse(await gh(['api', `repos/${REPO}/${path}`, ...extra]) || 'null') as T;
/* PRs and checks over REST: gh's pr commands use GraphQL, whose hourly limit a busy host runs out of. */
const prsByHead = async (branch: string) => (await api<RestPull[]>(`pulls?head=${REPO!.split('/')[0]}:${encodeURIComponent(branch)}&state=all&per_page=5`)).map(restPr);
/** One PR with GitHub's mergeability (only the single-PR endpoint has it). */
const prDetail = async (n: number) => restPr(await api<RestPull>(`pulls/${n}`));
type CheckRun = { id: number; name: string; status: string; conclusion: string | null; details_url?: string };
let checksWarned = '';
/**
 * A commit's check runs. A token without the Checks permission (a fine-grained PAT gets 403 there) reads the same
 * runs as GitHub Actions jobs, which only need Actions read; a failure is noted once, never swallowed into "no checks"
 * (that left every PR "waiting for CI" for hours on 2026-11-29).
 */
async function checkRuns(sha: string): Promise<CheckRun[]> {
  try {
    return (await api<{ check_runs: CheckRun[] }>(`commits/${sha}/check-runs?per_page=100`)).check_runs;
  } catch (e) {
    const why = (e as Error).message.split('\n')[0];
    const runs = await api<{ workflow_runs: { id: number }[] }>(`actions/runs?head_sha=${sha}&per_page=50`);
    const jobs: CheckRun[] = [];
    for (const r of runs.workflow_runs) jobs.push(...(await api<{ jobs: (CheckRun & { html_url?: string })[] }>(`actions/runs/${r.id}/jobs?per_page=100`)).jobs.map((j) => ({ ...j, details_url: j.html_url })));
    if (why !== checksWarned) { checksWarned = why; console.warn(`[orchestrator] check runs unreadable (${why}); reading Actions jobs instead.`); }
    return jobs;
  }
}
const prChecks = async (sha: string) => checkBuckets(await checkRuns(sha));

/** Every page of a GitHub list (100 per page). A busy PR passes 100 comments, and the maintainer's newest reply is on the last page. */
async function apiAll<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await api<T[]>(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    out.push(...(batch ?? []));
    if (!batch || batch.length < 100) break;
  }
  return out;
}
const comment = (n: number, body: string) => gh(['api', `repos/${REPO}/issues/${n}/comments`, '-f', `body=${MC_MARK}\n${body}`]);
async function labels(n: number, add: string[], remove: string[]) {
  if (add.length) await gh(['api', `repos/${REPO}/issues/${n}/labels`, ...add.flatMap((l) => ['-f', `labels[]=${l}`])]);
  for (const l of remove) await gh(['api', '-X', 'DELETE', `repos/${REPO}/issues/${n}/labels/${encodeURIComponent(l)}`]).catch(() => undefined);
}
async function ensureLabels() {
  const want: [string, string, string][] = [
    [QUEUED_LABEL, 'B18CFF', 'Queued for a Claude agent from Mission Control'],
    [STATUS_LABEL, '62738F', 'Mission Control orchestrator heartbeat'],
    [REPAIR_LABEL, 'FF8A3D', 'The one failing PR whose agent may fix it now (Mission Control repair queue)'],
    [MAIN_FIX_LABEL, 'FF5C7A', 'The default branch is red: the orchestrator is fixing it'],
    [FLAKY_LABEL, 'FFB547', 'A CI check that fails PRs at random (found by the orchestrator)'],
    [HOLD_LABEL, '62738F', 'The orchestrator does not merge this PR on its own'],
    ...Object.keys(AGENT_STATES).map((s) => [`agent-state:${s}`, AGENT_STATES[s as AgentState].attention ? 'FFB547' : '38C6FF', AGENT_STATES[s as AgentState].label] as [string, string, string]),
    ...REVIEW_KINDS.flatMap((k) => (['running', 'pass', 'fail'] as const).map((v) => [`review:${k}:${v}`, v === 'pass' ? '47E0A0' : v === 'fail' ? 'FF5C7A' : 'B18CFF', `${k} reviewer: ${v}`] as [string, string, string])),
  ];
  for (const [name, color, description] of want) await gh(['label', 'create', name, '--repo', REPO!, '--color', color, '--description', description, '--force']).catch(() => undefined);
}

interface GhIssue { number: number; title: string; state: 'open' | 'closed'; labels: { name: string }[]; assignees?: { login: string }[]; pull_request?: unknown; sub_issues_summary?: { total: number; completed: number } }

/* ---------- processes ---------- */
/** Reviewers normally write something every few minutes; this much silence means one is hung. */
const REVIEW_STALL_MINUTES = 45;
/** Stop a detached claude run and the commands it started (its own process group). */
const stop = (pid: number | null) => { if (!pid || !alive(pid)) return; try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } };
// A pid alone can be reused once its run has exited (after a restart, a long night), and a reused pid would look like a
// reviewer that never finishes. Where /proc exists (Linux), the process must also be a claude run.
const isClaude = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('claude'); } catch { return !existsSync('/proc/self'); } };
const alive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); } catch { return false; } return isClaude(pid); };
const readLog = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const quietMinutes = (p: string) => (existsSync(p) ? (Date.now() - statSync(p).mtimeMs) / 60_000 : 0);

function claude(cwd: string, prompt: string, args: string[], tag: string, resume?: string | null): { pid: number | null; log: string } {
  const log = join(LOGS, `${tag}-${Date.now()}.log`);
  const fd = openSync(log, 'a');
  const child = spawn('claude', ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...(resume ? ['--resume', resume] : []), ...args], { cwd, detached: true, stdio: ['ignore', fd, fd] });
  child.on('error', (e) => writeFileSync(log, JSON.stringify({ type: 'result', subtype: 'error_spawn', is_error: true, result: String(e) }) + '\n', { flag: 'a' }));
  child.unref();
  closeSync(fd);
  return { pid: child.pid ?? null, log };
}

/* ---------- context for fresh agents ---------- */
type RawComment = { id: number; body: string; created_at: string; html_url?: string; user?: { type?: string } };
async function comments(issue: number, pr: number | null): Promise<Comment[]> {
  const get = (path: string, where: Comment['where']) => apiAll<RawComment>(path).then((cs) => cs.map((c) => ({ id: c.id, body: c.body ?? '', created_at: c.created_at, url: c.html_url, where, user: c.user }))).catch(() => [] as Comment[]);
  const all = [
    ...(await get(`issues/${issue}/comments`, 'issue')),
    ...(pr ? await get(`issues/${pr}/comments`, 'pr') : []),
    ...(pr ? await get(`pulls/${pr}/comments`, 'pr') : []),
  ];
  return all.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
async function decisionsText(cfg: ReturnType<typeof loadConfig>): Promise<string> {
  const b64 = await gh(['api', `repos/${REPO}/contents/${cfg.decisionsFile}`, '--jq', '.content']).catch(() => '');
  return b64 ? Buffer.from(b64.replace(/\s/g, ''), 'base64').toString('utf8') : '(no decisions file)';
}
/** Everything recorded about an issue, for an author or reviewer that starts with no memory. */
async function pack(s: State, cfg: ReturnType<typeof loadConfig>, issue: number, key: string, r?: Run): Promise<string> {
  const i = await api<{ number: number; title: string; body: string | null; labels: { name: string }[]; milestone: { title: string } | null }>(`issues/${issue}`);
  const parent = await api<{ number: number; title: string; body: string | null }>(`issues/${issue}/parent`).catch(() => null);
  const blockers = await api<{ number: number; title: string; state: string }[]>(`issues/${issue}/dependencies/blocked_by?per_page=100`).catch(() => []);
  const dependencies = [];
  for (const b of blockers.filter((x) => x.state === 'closed').slice(0, 8)) {
    const prs = JSON.parse(await gh(['pr', 'list', '--repo', REPO!, '--state', 'merged', '--search', `#${b.number} in:body`, '--json', 'number,title,body,files', '--limit', '1']).catch(() => '[]')) as { number: number; title: string; body: string; files: { path: string }[] }[];
    dependencies.push({ number: b.number, title: b.title, pr: prs[0] ? { number: prs[0].number, title: prs[0].title, body: prs[0].body, files: prs[0].files.map((f) => f.path) } : null });
  }
  const cs = await comments(issue, r?.pr ?? null);
  return contextPack({
    issue: { number: i.number, title: i.title, body: i.body ?? '', labels: i.labels.map((l) => l.name), milestone: i.milestone?.title ?? null },
    comments: cs, parent: parent ? { number: parent.number, title: parent.title, body: parent.body ?? '' } : null, dependencies,
    decisions: await decisionsText(cfg), pendingDecisions: s.pendingRows,
    history: r?.history, replies: r ? cs.filter((c) => c.where === 'pr' && (isHuman(c) || c.body.startsWith('agent-reply:'))) : undefined,
  }, key);
}

/** The maintainer's new comments on a run's issue and PR: queue them for the decision log and for the author. */
async function readOwnerComments(s: State, r: Run) {
  const cs = await comments(r.issue, r.pr);
  const k = `run:${r.issue}`;
  const fresh = cs.filter((c) => c.id > (s.seen[k] ?? 0) && isHuman(c));
  if (cs.length) s.seen[k] = Math.max(s.seen[k] ?? 0, ...cs.map((c) => c.id));
  if (!fresh.length) return;
  s.decisionInputs.push(...fresh.map((c) => ({ issue: r.issue, key: r.key, url: c.url, body: c.body, at: c.created_at })));
  (r.peNotes ??= []).push(...fresh.map((c) => c.body));
  note(s, r.issue, `${Owner()} commented (${fresh.length}): queued for the agent and the decision log`);
}
const peBlock = (notes: string[]) => `${Owner()} commented on GitHub:\n\n${notes.map((b) => `> ${b.replace(/\n/g, '\n> ')}`).join('\n\n')}\n\nThese are decisions: follow them.`;

/** An issue waiting for the maintainer gets their answer: the author carries on, and the PR is reviewed afresh with the decision in context. */
async function answerWaiting(s: State, r: Run, cfg: ReturnType<typeof loadConfig>): Promise<boolean> {
  if ((r.state !== 'needs-you' && r.state !== 'ready') || alive(r.pid) || !r.peNotes?.length) return false;
  // A reply by hand is the maintainer's go-ahead: it clears a railguard stop and gives the issue a fresh budget.
  r.halted = undefined; r.runs = 0; r.reviewRounds = {};
  if (!(await allow(s, cfg, r, 'author'))) return true;
  const msg = `${peBlock(r.peNotes)} Carry on with the issue accordingly. If you change code, run the checks and push; if ${owner()} said a finding is not to be fixed, reply on the PR with "agent-reply:" and leave the code. If you are still blocked, ask again with an "agent-question:" comment.`;
  r.peNotes = [];
  r.nudged = false;
  const p = r.sessionId ? claude(r.dir, msg, authorArgs(cfg.claudeArgs, r), `${r.key}-answer`, r.sessionId)
    : claude(r.dir, authorPrompt({ issue: r.issue, title: r.title, pack: await pack(s, cfg, r.issue, r.key, r) }) + '\n\n' + msg, authorArgs(cfg.claudeArgs, r), `${r.key}-answer`);
  r.pid = p.pid; r.log = p.log;
  r.reviewedSha = null; // review again, even without a new commit: the reviewers now know the maintainer's decision
  r.round = Math.min(r.round, cfg.maxFixRounds - 1); // and allow one more fix round after it
  await setState(s, r, r.pr ? 'fixing' : 'working');
  note(s, r.issue, `${Owners()} answer sent to the agent; the PR will be reviewed again`);
  return true;
}

/** Turn the maintainer's comments into decisions.md rows on one rolling PR that they approve. */
const RECORD_TRIES = 3;
async function scribe(s: State, cfg: ReturnType<typeof loadConfig>) {
  // A commit or push that failed is retried on its own, with backoff, so the scribe isn't run (and paid for) again.
  if (s.unrecorded) {
    const u = s.unrecorded;
    if (Date.now() < u.next) return;
    try { await recordDecisions(s, cfg, u.ds, u.inputs); s.unrecorded = null; } catch (e) { failedRecord(s, u, e); }
    return;
  }
  if (s.scribe) {
    if (alive(s.scribe.pid)) return;
    const limited = usageLimit(parseResult(readLog(s.scribe.log))?.text);
    if (limited) { s.decisionInputs.unshift(...s.scribe.inputs); s.scribe = null; pause(s, limited, 'the decision scribe'); return; }
    const res = parseResult(readLog(s.scribe.log));
    const ds = res ? parseDecisions(res.text) : null;
    const inputs = s.scribe.inputs;
    s.scribe = null;
    if (!ds) {
      // Back off instead of paying for a fresh scribe run every check; after 3 tries drop these comments
      // (agents still read them in their context packs).
      s.scribeTries = (s.scribeTries ?? 0) + 1;
      if (s.scribeTries >= RECORD_TRIES) { s.scribeTries = 0; note(s, null, `decision scribe gave no usable answer ${RECORD_TRIES} times; skipped ${inputs.length} comments (agents still read them)`); return; }
      s.decisionInputs.unshift(...inputs); s.scribeNext = Date.now() + s.scribeTries * 10 * 60_000;
      note(s, null, `decision scribe gave no usable answer; retrying in ${s.scribeTries * 10} min`); return;
    }
    s.scribeTries = 0;
    if (!ds.length) { note(s, null, `decision scribe: nothing to record from ${inputs.length} comments`); return; }
    // The branch is the orchestrator's own and has no open PR when it is recreated, so --force is safe there.
    try { await recordDecisions(s, cfg, ds, inputs); } catch (e) { failedRecord(s, { ds, inputs, tries: 0, next: 0 }, e); }
    return;
  }
  if (!s.decisionInputs.length || Date.now() < (s.scribeNext ?? 0)) return;
  if (!(await allow(s, cfg, null, 'other'))) return;
  const inputs = s.decisionInputs.splice(0, 20);
  const p = claude(HOME, scribePrompt(inputs, await decisionsText(cfg)), withModel(withEffort(['--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash'], cfg.effort), cfg.model), 'decision-scribe');
  s.scribe = { pid: p.pid, log: p.log, inputs };
  note(s, null, `decision scribe reading ${inputs.length} of ${owners()} comments`);
}

function failedRecord(s: State, u: NonNullable<State['unrecorded']>, e: unknown) {
  const err = e as { stderr?: string; message: string };
  const why = (err.stderr || err.message).trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
  const tries = u.tries + 1;
  if (tries >= RECORD_TRIES) {
    s.unrecorded = null;
    note(s, null, `gave up recording decisions after ${tries} tries (${why}). Agents still read ${owners()} comments in their context packs.`);
    return;
  }
  s.unrecorded = { ...u, tries, next: Date.now() + tries * 10 * 60_000 };
  note(s, null, `couldn't record decisions, retrying in ${tries * 10} min: ${why}`);
}

async function recordDecisions(s: State, cfg: ReturnType<typeof loadConfig>, ds: ReturnType<typeof parseDecisions> & object, inputs: DecisionInput[]) {
  const wt = join(HOME, 'decisions');
  const branch = 'mc/decisions';
  // Reuse the open decisions PR, whichever host opened it (GitHub, not this host's state, is the truth when
  // several orchestrators run); once it has merged or closed, start a fresh branch from main.
  const openPR = (await prsByHead(branch)).find((p) => p.state === 'OPEN')?.number ?? null;
  const open = !!openPR;
  s.decisionsPR = openPR;
  // The branch's tip now, so a recreate never overwrites rows another host pushed a moment ago.
  const tip = (await run$('git', ['-C', CHECKOUT, 'ls-remote', 'origin', `refs/heads/${branch}`])).stdout.split(/\s/)[0] ?? '';
  if (!existsSync(wt)) await run$('git', ['-C', CHECKOUT, 'worktree', 'add', '-f', '--detach', wt]);
  await run$('git', ['-C', wt, 'fetch', '-q', 'origin', 'main', ...(open ? [`+refs/heads/${branch}:refs/remotes/origin/${branch}`] : [])]);
  // -f: this worktree is the orchestrator's own, so drop anything a failed attempt left behind.
  if (open) await run$('git', ['-C', wt, 'checkout', '-q', '-f', '-B', branch, `origin/${branch}`]);
  else await run$('git', ['-C', wt, 'checkout', '-q', '-f', '-B', branch, 'origin/main']);
  const file = join(wt, cfg.decisionsFile);
  // A repo's first decision creates the file.
  if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, '# Decisions\n\nDecisions recorded from GitHub comments by the Mission Control orchestrator.\n'); }
  // Rows still waiting in the open PR (from any host), for the context packs.
  const mainRows = new Set((await run$('git', ['-C', wt, 'show', `origin/main:${cfg.decisionsFile}`]).catch(() => ({ stdout: '' }))).stdout.split('\n'));
  s.pendingRows = readFileSync(file, 'utf8').split('\n').filter((l) => /^\| D-\d+ \|/.test(l) && !mainRows.has(l));
  const { md, ids } = appendDecisions(readFileSync(file, 'utf8'), ds, new Date().toISOString().slice(0, 10));
  writeFileSync(file, md);
  const rows = md.split('\n').filter((l) => ids.some((id) => l.startsWith(`| ${id} |`)));
  const issues = [...new Set(inputs.map((i) => i.issue))];
  // A Conventional Commits message, and no hooks: repos often lint commit messages, and their pre-commit hooks need
  // the repo's toolchain (pnpm, uv), which this bare worktree doesn't have. The PR's CI still checks the file.
  await run$('git', ['-C', wt, 'add', '--', cfg.decisionsFile]);
  await run$('git', ['-C', wt, 'commit', '-q', '--no-verify', '-m', `docs(decisions): record ${ids.join(', ')} from ${owners()} comments on ${issues.map((n) => '#' + n).join(', ')}`]);
  // A rejected push (another host pushed first) fails this attempt, and the retry starts from the new tip.
  await run$('git', ['-C', wt, 'push', '-q', ...(open ? [] : [`--force-with-lease=refs/heads/${branch}:${tip}`]), 'origin', `HEAD:${branch}`]);
  s.pendingRows.push(...rows);
  if (!s.decisionsPR) {
    const body = [`Decisions ${owner()} made in GitHub comments, captured by the Mission Control orchestrator so that every fresh agent and reviewer reads them. Each row cites its source. Edit or delete rows before merging if the wording is off.`, '', ...issues.map((n) => `Refs #${n}`), '', MC_MARK].join('\n');
    const url = (await gh(['pr', 'create', '--repo', REPO!, '--head', branch, '--base', 'main', '--title', `Record decisions from ${owners()} comments`, '--body', body])).trim();
    s.decisionsPR = Number(url.split('/').pop());
  }
  for (const n of issues) await comment(n, `Recorded as ${ids.join(', ')} in the decision log (PR #${s.decisionsPR}). Agents and reviewers will follow it from now on.`);
  note(s, null, `recorded ${ids.join(', ')} in PR #${s.decisionsPR}`);
}

/* ---------- one check ---------- */
async function tick(s: State) {
  const cfg = loadConfig();
  const lim = { maxFixRounds: cfg.maxFixRounds, stallMinutes: cfg.stallMinutes };

  // 1. The queue, and each item's dependencies.
  const queued = (await api<GhIssue[]>(`issues?state=open&labels=${encodeURIComponent(QUEUED_LABEL)}&per_page=100`)).filter((i) => !i.pull_request && !s.runs.some((r) => r.issue === i.number));
  const queue: { issue: number; key: string; title: string; requestedAt: string; waitingOn: number[]; rank: number; note?: string }[] = [];
  for (const i of queued) {
    const blockers = await api<GhIssue[]>(`issues/${i.number}/dependencies/blocked_by?per_page=100`).catch(() => [] as GhIssue[]);
    const subs = i.sub_issues_summary ? i.sub_issues_summary.total - i.sub_issues_summary.completed : 0;
    const waitingOn = blockers.filter((b) => b.state === 'open').map((b) => b.number);
    const comments = await apiAll<{ body: string; created_at: string }>(`issues/${i.number}/comments`);
    const req = [...comments].reverse().find((c) => c.body.startsWith('agent-request:'));
    const noteText = req ? requestNote(req.body) : undefined;
    if (subs > 0) {
      await labels(i.number, [], [QUEUED_LABEL]);
      await comment(i.number, `The orchestrator can't start #${i.number}: it has ${subs} open sub-issues. Send those instead.`);
      note(s, i.number, 'skipped: has open sub-issues');
      continue;
    }
    const key = waitingOn.join(',');
    if (waitingOn.length && s.blockedNoted[i.number] !== key) {
      s.blockedNoted[i.number] = key;
      await labels(i.number, ['agent-state:blocked'], []);
      note(s, i.number, `waiting on ${waitingOn.map((b) => '#' + b).join(', ')}`);
    }
    queue.push({ issue: i.number, key: i.title.match(/^([A-Z]{2,5}-\d+):/)?.[1] ?? '#' + i.number, title: i.title, requestedAt: req?.created_at ?? '', waitingOn, rank: nextRank(i.labels.map((l) => l.name)), note: noteText });
  }

  // 2. Start what is ready, while slots are free (and only where agents can actually work).
  const untrusted = untrustedCheckout();
  if (untrusted && queue.some((q) => !q.waitingOn.length) && s.log[0]?.msg !== TRUST_HELP) note(s, null, TRUST_HELP);
  const paused = pausedNow(s);
  // Runs keep their worktree until the PR merges, so the start command's worktree limit caps them too.
  const free = untrusted || paused || s.holdStarts ? 0 : freeSlots({ maxParallel: cfg.maxParallel, busy: s.runs.filter((r) => BUSY.includes(r.state)).length, runs: s.runs.length, maxWorktrees: cfg.maxWorktrees ?? 9 });
  for (const n of pickStarts(queue, free)) {
    const q = queue.find((x) => x.issue === n)!;
    // Another host may have started it since this check read the queue.
    if (!(await allow(s, cfg, null, 'other'))) break;
    const now = await api<GhIssue>(`issues/${n}`).catch(() => null);
    if (!now || now.state !== 'open' || !now.labels.some((l) => l.name === QUEUED_LABEL)) { note(s, n, 'skipped: no longer queued (another orchestrator host may have taken it)'); continue; }
    try {
      const out = await run$('bash', ['-lc', cfg.start.replace(/\{n\}/g, String(n))], { cwd: CHECKOUT, maxBuffer: 4 * 1024 * 1024 });
      const where = parseStartOutput(out.stdout + out.stderr);
      if (!where) throw new Error(`couldn't read the worktree from the start command's output:\n${(out.stdout + out.stderr).slice(-600)}`);
      const own = issueRunSettings(now.labels.map((l) => l.name));
      const a = claude(where.dir, authorPrompt({ issue: n, title: q.title, note: q.note, pack: await pack(s, cfg, n, q.key) }), authorArgs(cfg.claudeArgs, own), `${q.key}-author`);
      s.runs.push({ issue: n, key: q.key, title: q.title, name: where.name, branch: where.branch, dir: where.dir, state: 'working', round: 0, since: new Date().toISOString(),
        sessionId: null, log: a.log, pid: a.pid, pr: null, reviewedSha: null, reviews: {}, runs: 1, ...own });
      delete s.blockedNoted[n];
      // Comments before the start are already in the context pack; only later ones are new decisions.
      s.seen[`run:${n}`] = Math.max(0, ...(await comments(n, null)).map((c) => c.id));
      await labels(n, ['agent-state:working'], [QUEUED_LABEL, 'agent-state:blocked']);
      note(s, n, `started: agent ${where.name} on ${where.branch}${own.model || own.effort ? ` (${[own.model, own.effort && own.effort + ' effort'].filter(Boolean).join(', ')})` : ''}`);
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message: string };
      // start.sh prints why it stopped on stdout (branch or worktree already there, too many worktrees), so keep both.
      const msg = [err.stdout, err.stderr].map((x) => x?.trim()).filter(Boolean).join('\n') || err.message;
      if (lostClaim(`${err.stdout ?? ''}\n${msg}`)) { note(s, n, 'skipped: another agent claimed it first'); continue; }
      if (noWorktreeSlot(msg)) {
        // Not a failure of the issue: it stays queued. Clear worktrees of closed issues and try again next check.
        const freed = await sweepWorktrees(s).catch(() => 0);
        if (s.blockedNoted[n] !== 'slots') { s.blockedNoted[n] = 'slots'; note(s, n, `no worktree slot free: stays queued${freed ? ` (removed ${freed} stale worktree${freed > 1 ? 's' : ''})` : ''}`); }
        break;
      }
      await labels(n, ['agent-state:needs-you'], [QUEUED_LABEL, 'agent-state:blocked']);
      await comment(n, `The orchestrator couldn't start an agent on #${n}:\n\n\`\`\`\n${msg.slice(-1500)}\n\`\`\``);
      note(s, n, 'start failed');
    }
  }

  // 3-4. Watch every run and act on what changed. Failing PRs are fixed one at a time (the repair queue).
  // While Claude's plan limit is in force, wait: anything started now would only hit it again.
  if (!paused) try { await repairQueue(s); } catch (e) { repairAllow = null; note(s, null, `repair queue check failed: ${(e as Error).message.split('\n')[0]}`); }
  if (!paused && !untrusted && cfg.autopilot?.mainFix !== false) try { await mainFixer(s, cfg); } catch (e) { note(s, null, `main fixer check failed: ${(e as Error).message.split('\n')[0]}`); }
  for (const r of paused ? [] : [...s.runs]) {
    try { await watch(s, r, cfg, lim); } catch (e) { note(s, r.issue, `check failed: ${(e as Error).message.split('\n')[0]}`); }
  }

  // Every other open PR that is only behind the base branch gets it merged in, so the maintainer never has to press "Update branch".
  if (!paused) try { await syncBehind(s); } catch (e) { note(s, null, `branch sync check failed: ${(e as Error).message.split('\n')[0]}`); }

  // The maintainer's comments become decisions on one rolling PR.
  if (!paused) try { await scribe(s, cfg); } catch (e) { note(s, null, `decision log failed: ${(e as Error).message.split('\n')[0]}`); }

  // 5. Heartbeat.
  await heartbeat(s, cfg, queue);
}

/**
 * Merge the base branch into open PRs that no run here owns (the maintainer's own, ones from other sessions, ones waiting for the
 * maintainer's merge) when they are green and only behind it; the up-to-date rule otherwise leaves them for the maintainer to update. A merge,
 * never a rebase, pinned to the head that was checked, so a push in between (or the other host) wins.
 */
let lastSyncScan = 0;
async function syncBehind(s: State) {
  // Each open PR costs a call for its mergeability, so look every five minutes, not every pass.
  if (Date.now() - lastSyncScan < 5 * 60_000) return;
  lastSyncScan = Date.now();
  const owned = [...s.runs.map((r) => r.pr ?? 0), s.mainFix?.pr ?? 0, s.decisionsPR ?? 0];
  const open = (await api<RestPull[]>('pulls?state=open&per_page=50')).filter((p) => !p.draft && !owned.includes(p.number));
  const prs = [];
  for (const p of open) prs.push(await prDetail(p.number));
  const cands = [];
  for (const p of prs) {
    if (p.mergeStateStatus !== 'BEHIND') continue;
    cands.push({ number: p.number, draft: false, behind: true, ci: prCi(await prChecks(p.headRefOid).catch(() => [])) });
  }
  for (const n of behindPrs(cands, owned, !mainState.failing.length && !mainState.pending, 3)) {
    const sha = prs.find((p) => p.number === n)!.headRefOid;
    try {
      await gh(['api', '-X', 'PUT', `repos/${REPO}/pulls/${n}/update-branch`, '-f', `expected_head_sha=${sha}`]);
      note(s, null, `PR #${n} was only behind the base branch: merged it in; CI runs again`);
    } catch (e) {
      note(s, null, `couldn't update PR #${n} with the base branch: ${(e as Error).message.split('\n')[0]}`);
    }
  }
}

async function observe(r: Run): Promise<Observation> {
  const log = readLog(r.log);
  r.sessionId ??= parseSessionId(log);
  const authorAlive = alive(r.pid);
  const issue = await api<GhIssue>(`issues/${r.issue}`);
  const prs = await prsByHead(r.branch);
  let p = prs.find((x) => x.state === 'OPEN') ?? prs.find((x) => x.state === 'MERGED') ?? prs[0];
  // No PR on the agent's branch: the agent may be working on a PR opened from another branch that closes this issue.
  // (The search API has a tight limit, so only once the author has stopped or the run already knows its PR.)
  if ((!p || p.state === 'CLOSED') && (!authorAlive || r.pr)) {
    const found = r.pr ? [await prDetail(r.pr).catch(() => null)].filter((x) => !!x) as Awaited<ReturnType<typeof prDetail>>[]
      : (JSON.parse(await gh(['api', `search/issues?q=${encodeURIComponent(`repo:${REPO} is:pr ${r.issue} in:body`)}&per_page=10`]).catch(() => '{"items":[]}')) as { items: { number: number; state: string; body: string | null; pull_request?: { merged_at: string | null } }[] }).items
        .map((i) => ({ number: i.number, state: (i.pull_request?.merged_at ? 'MERGED' : i.state === 'open' ? 'OPEN' : 'CLOSED') as 'OPEN' | 'CLOSED' | 'MERGED', body: i.body ?? '' }));
    const hit = closingPr(r.issue, found);
    if (hit) p = await prDetail(hit.number);
  }
  // The list endpoint has no mergeability: read the open PR itself.
  if (p && p.state === 'OPEN') p = await prDetail(p.number);
  let ci: Observation['ci'] = null;
  if (p && p.state === 'OPEN') ci = prCi(await prChecks(p.headRefOid).catch(() => []));
  // A head that may be our own merge of the base branch: read its parents so step() can tell.
  let headParents: string[] | undefined;
  if (p && p.state === 'OPEN' && r.syncFrom && p.headRefOid !== r.reviewedSha) {
    headParents = await api<{ parents: { sha: string }[] }>(`commits/${p.headRefOid}`).then((c) => c.parents.map((x) => x.sha)).catch(() => undefined);
  }
  const reviewers: Observation['reviewers'] = {};
  let limitedUntil: number | null = null;
  const limitedReviews: ReviewKind[] = [];
  for (const k of REVIEW_KINDS) {
    const rv = r.reviews[k]; if (!rv || rv.verdict !== 'running') continue;
    // A reviewer that has written nothing for this long is hung: stop it, and step() starts fresh ones on the head once.
    if (alive(rv.pid) && quietMinutes(rv.log) >= REVIEW_STALL_MINUTES) {
      stop(rv.pid);
      reviewers[k] = { alive: false, result: null, stalled: true };
      continue;
    }
    const done = alive(rv.pid) ? null : parseResult(readLog(rv.log));
    const limited = usageLimit(done?.text);
    if (limited) { limitedUntil = Math.max(limitedUntil ?? 0, limited); limitedReviews.push(k); continue; }
    reviewers[k] = { alive: alive(rv.pid), result: done ? parseVerdict(done.text) ?? { verdict: 'fail', findings: [{ title: 'No verdict', detail: `The reviewer finished without a JSON verdict. Its last words: ${done.text.slice(-300)}` }] } : null };
  }
  return {
    authorAlive, authorResult: authorAlive ? null : parseResult(log), question: authorAlive || p ? null : openQuestion(await comments(r.issue, null)), quietMinutes: quietMinutes(r.log), issueClosed: issue.state === 'closed',
    pr: p ? { number: p.number, state: p.state === 'OPEN' ? 'open' : p.state === 'MERGED' ? 'merged' : 'closed', headSha: p.headRefOid } : null, ci, reviewers,
    conflict: p?.state === 'OPEN' && p.mergeable === 'CONFLICTING',
    behind: p?.state === 'OPEN' && p.mergeStateStatus === 'BEHIND', headParents, mainPassing: mainState.passing,
    limitedUntil, limitedReviews,
    released: !authorAlive && !p && !(issue.assignees ?? []).length && !issue.labels.some((l) => l.name === 'status:in-progress'),
  };
}

async function watch(s: State, r: Run, cfg: ReturnType<typeof loadConfig>, lim: { maxFixRounds: number; stallMinutes: number }) {
  const o = await observe(r);
  if (o.pr) r.pr = o.pr.number;
  await readOwnerComments(s, r);
  if (await answerWaiting(s, r, cfg)) return;
  if (r.halted) return; // stopped by the railguard: wait for the maintainer's reply
  if (await afterLimit(s, r, o, cfg)) return;
  for (const a of step(r, o, lim)) await act(s, r, a, o, cfg);
  if (r.state === 'ready' && o.pr?.state === 'open' && cfg.autoMerge?.enabled) await autoMerge(s, r, o, cfg);
  await answerWaiting(s, r, cfg); // the maintainer may have answered before the issue reached them
}

/**
 * Claude's plan limit is not a verdict. A reviewer it stopped is dropped and the head commit is reviewed again
 * after the reset; an author it stopped is resumed in its own session after the reset.
 */
async function afterLimit(s: State, r: Run, o: Observation, cfg: ReturnType<typeof loadConfig>): Promise<boolean> {
  if (r.limitResume && !o.authorAlive) {
    r.limitResume = false;
    if (!(await allow(s, cfg, r, 'author'))) return true;
    const p = r.sessionId ? claude(r.dir, LIMIT_RESUME_PROMPT, authorArgs(cfg.claudeArgs, r), `${r.key}-resume`, r.sessionId)
      : claude(r.dir, authorPrompt({ issue: r.issue, title: r.title, pack: await pack(s, cfg, r.issue, r.key, r) }), authorArgs(cfg.claudeArgs, r), `${r.key}-resume`);
    r.pid = p.pid; r.log = p.log;
    note(s, r.issue, 'resumed the agent after the usage limit reset');
    return true;
  }
  const authorLimited = !o.authorAlive ? usageLimit(o.authorResult?.text) : null;
  if (o.limitedReviews?.length) {
    for (const k of o.limitedReviews) delete r.reviews[k];
    r.reviewedSha = null;
    await labels(r.issue, [], o.limitedReviews.map((k) => `review:${k}:running`));
  }
  if (authorLimited) r.limitResume = true;
  const until = Math.max(authorLimited ?? 0, o.limitedUntil ?? 0);
  if (!until) return false;
  pause(s, until, `#${r.issue}${authorLimited ? "'s agent" : "'s reviewers"}`);
  return true;
}

/**
 * Remove a finished run's worktree (and its docker compose stack), as the repo's cleanup.sh would. Once the PR is merged
 * or the issue closed (`force`), whatever is left uncommitted is build output or scratch files and goes too; a
 * released, still-open issue keeps a worktree with uncommitted changes.
 */
async function removeWorktree(dir: string, force: boolean): Promise<string> {
  if (!dir || !existsSync(dir)) return 'worktree already gone';
  const dirty = (await run$('git', ['-C', dir, 'status', '--porcelain']).then((x) => x.stdout.trim()).catch(() => '')) !== '';
  if (dirty && !force) return `kept the worktree ${dir}: it has uncommitted changes`;
  const env = (() => { try { return readFileSync(join(dir, '.worktree.env'), 'utf8'); } catch { return ''; } })();
  const project = env.match(/^COMPOSE_PROJECT_NAME=(.+)$/m)?.[1].trim();
  if (project) await run$('docker', ['compose', '-p', project, 'down', '-v'], { cwd: dir }).catch(() => undefined);
  return run$('git', ['-C', CHECKOUT, 'worktree', 'remove', ...(force ? ['--force'] : []), dir]).then(() => `removed the worktree ${dir}`, (e) => `couldn't remove the worktree ${dir}: ${(e as Error).message.split('\n')[0]}`);
}

/**
 * Remove agent worktrees no run owns whose issue is closed (left by runs that ended before the orchestrator cleaned
 * up after itself, or kept for uncommitted changes), so they stop taking the start command's slots.
 */
async function sweepWorktrees(s: State): Promise<number> {
  const out = await run$('git', ['-C', CHECKOUT, 'worktree', 'list', '--porcelain']).then((x) => x.stdout).catch(() => '');
  const keep = new Set([CHECKOUT, ...s.runs.map((r) => r.dir), s.mainFix?.dir ?? ''].map((d) => resolve(d || '/')));
  let removed = 0;
  for (const dir of [...out.matchAll(/^worktree (.+)$/gm)].map((m) => m[1])) {
    if (keep.has(resolve(dir))) continue;
    const n = (() => { try { return Number(readFileSync(join(dir, '.agent-issue'), 'utf8').trim()); } catch { return 0; } })();
    if (!n) continue;
    const closed = await api<GhIssue>(`issues/${n}`).then((i) => i.state === 'closed').catch(() => false);
    if (!closed) continue;
    const msg = await removeWorktree(dir, true);
    note(s, n, `stale worktree: ${msg}`);
    if (msg.startsWith('removed')) removed++;
  }
  return removed;
}

async function setState(s: State, r: Run, st: AgentState, why?: string) {
  if (st === 'needs-you' && r.repairing) await releaseRepair(s, r, `it needs ${owner()} now`);
  if (r.state === st && !why) return;
  const old = r.state;
  r.state = st; r.since = new Date().toISOString(); r.note = why;
  await labels(r.issue, [`agent-state:${st}`], old !== st ? [`agent-state:${old}`] : []);
  if (why && AGENT_STATES[st].attention) await comment(r.issue, `**${AGENT_STATES[st].label}.** ${why}${st === 'ready' ? '' : '\n\nLogs: `' + r.log + '`'}`);
  note(s, r.issue, `${AGENT_STATES[st].label}${why ? ': ' + why : ''}`);
}

async function act(s: State, r: Run, a: Action, o: Observation, cfg: ReturnType<typeof loadConfig>) {
  switch (a.do) {
    case 'state': if (a.synced) r.syncNoted = a.synced; return setState(s, r, a.state, a.note);
    case 'sync': {
      // GitHub merges the base branch into the PR branch (never a rebase), so the reviewed commits stay as they are.
      r.syncFrom = a.sha;
      try {
        await gh(['api', '-X', 'PUT', `repos/${REPO}/pulls/${o.pr!.number}/update-branch`, '-f', `expected_head_sha=${a.sha}`]);
        note(s, r.issue, `PR #${o.pr!.number} was behind the base branch: merged it in; CI runs again, reviews carry over`);
      } catch (e) {
        delete r.syncFrom; // try again next pass instead of waiting for a head that will never come
        note(s, r.issue, `couldn't update PR #${o.pr!.number} with the base branch: ${(e as Error).message.split('\n')[0]}`);
      }
      return;
    }
    case 'rerun': {
      // One re-run of the failed jobs on this head (they pass on the default branch), before the agent is woken.
      (r.rerunShas ??= []).push(a.sha); r.rerunShas = r.rerunShas.slice(-20);
      r.rerun = { sha: a.sha, checks: a.checks };
      const runs = { check_runs: await checkRuns(a.sha) };
      const ids = [...new Set(runs.check_runs.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out').map((c) => c.details_url?.match(/\/runs\/(\d+)/)?.[1]).filter(Boolean))] as string[];
      for (const id of ids) await gh(['run', 'rerun', id, '--failed', '--repo', REPO!]).catch((e) => note(s, r.issue, `couldn't re-run ${id}: ${(e as Error).message.split('\n')[0]}`));
      note(s, r.issue, `CI failed on ${a.checks.join(', ')}, which pass on ${mainState.branch}: re-ran the failed jobs once before waking the agent`);
      return;
    }
    case 'flake': {
      r.rerun = undefined;
      const got = recordFlakes({ flakes: s.flakes ?? [], checks: a.checks, pr: o.pr!.number, now: Date.now(), reported: s.flakyReported ?? {} });
      s.flakes = got.flakes;
      note(s, r.issue, `${a.checks.join(', ')} passed on the re-run: a flaky check`);
      if (cfg.autopilot?.flaky !== false) for (const check of got.stabilize) await openFlakyIssue(s, check);
      return;
    }
    case 'carry': {
      r.reviewedSha = a.sha; r.syncedSha = a.sha;
      note(s, r.issue, `${a.sha.slice(0, 7)} only merges the base branch into the reviewed head: reviews carry over`);
      return;
    }
    case 'finish': {
      if (r.repairing) await releaseRepair(s, r, `PR #${r.pr ?? '?'} is merged`);
      await labels(r.issue, [], [`agent-state:${r.state}`]);
      s.runs = s.runs.filter((x) => x !== r);
      if (a.note) await comment(r.issue, `**Done.** ${a.note}`);
      // Free the worktree too, or the start command still counts it against its nine slots.
      note(s, r.issue, await removeWorktree(r.dir, !a.note));
      note(s, r.issue, a.note ? 'done: released without a PR, slot freed' : `done: PR #${r.pr ?? '?'} merged, slot freed`);
      return;
    }
    case 'review': {
      if (!(await allow(s, cfg, r, 'review', REVIEW_KINDS.length, a.sha))) return;
      if (a.restart) {
        // One reviewer hung: stop the others on this head too, so all three verdicts come from the same fresh round.
        for (const k of REVIEW_KINDS) if (r.reviews[k]?.verdict === 'running') stop(r.reviews[k]!.pid);
        (r.reviewRestarts ??= []).push(a.sha);
        note(s, r.issue, `a reviewer wrote nothing for ${REVIEW_STALL_MINUTES} minutes, so it was stopped; starting fresh reviewers on ${a.sha.slice(0, 7)}`);
      }
      // Bring the worktree to the PR head the reviewers should see.
      await run$('git', ['-C', r.dir, 'fetch', '-q', 'origin', r.branch]).catch(() => undefined);
      await run$('git', ['-C', r.dir, 'merge', '-q', '--ff-only', 'FETCH_HEAD']).catch(() => undefined);
      const base = (await api<{ base: { ref: string } }>(`pulls/${o.pr!.number}`).then((x) => x.base.ref).catch(() => 'main')) || 'main';
      const scratch = join(HOME, 'review', r.key, a.sha.slice(0, 7));
      mkdirSync(scratch, { recursive: true });
      const ctx = await pack(s, cfg, r.issue, r.key, r);
      const old = REVIEW_KINDS.flatMap((k) => (['running', 'pass', 'fail'] as const).map((v) => `review:${k}:${v}`));
      for (const k of REVIEW_KINDS) {
        const rc = { ...DEFAULT_REVIEWERS[k], ...cfg.reviewers?.[k] };
        const prompt = reviewerPrompt(k, { repo: REPO!, issue: r.issue, title: r.title, pr: o.pr!.number, sha: a.sha, base: `origin/${base}`, sources: rc.sources, scratch, instructions: rc.instructions, pack: ctx });
        const args = withModel(withEffort(['--allowedTools', ...REVIEWER_TOOLS[k], '--disallowedTools', ...REVIEWER_DENY, ...(rc.claudeArgs ?? [])], r.effort ?? cfg.effort), r.model ?? cfg.model);
        const p = claude(r.dir, prompt, args, `${r.key}-review-${k}`);
        r.reviews[k] = { pid: p.pid, log: p.log, verdict: 'running' };
      }
      r.reviewedSha = a.sha;
      await labels(r.issue, REVIEW_KINDS.map((k) => `review:${k}:running`), old.filter((l) => !l.endsWith(':running')));
      await setState(s, r, 'reviewing');
      note(s, r.issue, `3 fresh reviewers started on ${a.sha.slice(0, 7)} (PR #${o.pr!.number})`);
      return;
    }
    case 'record-reviews': {
      for (const k of REVIEW_KINDS) {
        const v = a.results[k]; const rv = r.reviews[k];
        if (!v || !rv || rv.verdict === v.verdict) continue;
        rv.verdict = v.verdict; rv.findings = v.findings;
        (r.history ??= []).push({ round: r.round + 1, kind: k as ReviewKind, verdict: v.verdict, findings: v.findings });
        await labels(r.issue, [`review:${k}:${v.verdict}`], [`review:${k}:running`]);
        await gh(['pr', 'comment', String(o.pr!.number), '--repo', REPO!, '--body', reviewComment(k as ReviewKind, r.reviewedSha ?? '', v, r.round + 1)]);
        note(s, r.issue, `${k} review: ${v.verdict}${v.findings.length ? ` (${v.findings.length} blocking)` : ''}`);
      }
      return;
    }
    case 'resume': {
      // A fix for a failing PR waits its turn: one agent at a time, across hosts, until the PR being fixed is merged.
      if (a.repair && repairAllow !== r.issue && !(await priorityRepair(s, r))) {
        if (r.state !== 'repair-queued') await setState(s, r, 'repair-queued');
        r.note = s.repairWhy || 'Waiting for the repair queue.';
        return;
      }
      if (a.nextRound) r.round += 1;
      if (a.nudge) r.nudged = true;
      if (r.peNotes?.length) { a = { ...a, prompt: `${peBlock(r.peNotes)}\n\n${a.prompt}` }; r.peNotes = []; }
      if (!(await allow(s, cfg, r, 'author'))) return;
      const p = r.sessionId ? claude(r.dir, a.prompt, authorArgs(cfg.claudeArgs, r), `${r.key}-fix${r.round}`, r.sessionId)
        : claude(r.dir, authorPrompt({ issue: r.issue, title: r.title, pack: await pack(s, cfg, r.issue, r.key, r) }) + '\n\n' + a.prompt, authorArgs(cfg.claudeArgs, r), `${r.key}-fix${r.round}`);
      r.pid = p.pid; r.log = p.log;
      await setState(s, r, 'fixing', undefined);
      note(s, r.issue, `round ${r.round}: findings sent back to the agent`);
      return;
    }
  }
}

/* ---------- the repair queue ---------- */
/** A next:N issue's failing PR is fixed without waiting for the repair lock (noted once per run). */
async function priorityRepair(s: State, r: Run): Promise<boolean> {
  const labelsNow = await api<GhIssue>(`issues/${r.issue}`).then((i) => i.labels.map((l) => l.name)).catch(() => [] as string[]);
  if (!fastLane(labelsNow, mainState.failing)) return false;
  if (!r.fastLaned) { r.fastLaned = true; note(s, r.issue, 'a next:N priority: its PR is fixed now, without waiting for the repair queue'); }
  return true;
}

/** The issue whose agent may fix its PR in this check (null: none of this host's). Set by repairQueue each check. */
let repairAllow: number | null = null;
/** The default branch's head and its checks, as read by this check's repair queue. */
let mainState: { branch: string; sha: string; failing: string[]; passing: string[]; pending: boolean } = { branch: 'main', sha: '', failing: [], passing: [], pending: true };

/**
 * Decide whose failing PR is fixed now. The lock is the mc:repairing label on one issue, so every host shares one
 * queue. It is held until that PR is merged (or the issue needs the maintainer), and nothing is fixed while the base branch is red.
 */
async function repairQueue(s: State) {
  repairAllow = null;
  const mine = s.runs.map((r) => r.issue);
  // A holder whose agent has gone quiet gives the lock up, so the PRs behind it aren't waiting on nobody.
  for (const r of s.runs) if (r.repairing && r.state === 'stalled' && givesUpLock(r.state)) await releaseRepair(s, r, 'its agent has gone quiet');
  const holders = async () => (await api<GhIssue[]>(`issues?state=open&labels=${encodeURIComponent(REPAIR_LABEL)}&per_page=100`)).filter((i) => !i.pull_request).map((i) => i.number);
  let held = await holders();
  const branch = (await gh(['api', `repos/${REPO}`, '--jq', '.default_branch']).catch(() => '')).trim() || 'main';
  const branchSha = (await gh(['api', `repos/${REPO}/commits/${branch}`, '--jq', '.sha']).catch(() => '')).trim();
  const all = { check_runs: branchSha ? await checkRuns(branchSha).catch(() => []) : [] };
  // Only the checks the branch's rules require decide whether it is red: a deploy that runs on every push, and
  // fails for reasons outside the code, must not hold every PR or start the main fixer.
  const required = await api<{ type: string; parameters?: { required_status_checks?: { context: string }[] } }[]>(`rules/branches/${branch}`)
    .then((rs) => rs.flatMap((r) => (r.type === 'required_status_checks' ? r.parameters?.required_status_checks ?? [] : []).map((c) => c.context))).catch(() => [] as string[]);
  const checks = { check_runs: requiredRuns(all.check_runs, required) };
  const mainFailing = failingChecks(checks.check_runs).map((c) => `${branch}: ${c}`);
  const mainSha = (await gh(['api', `repos/${REPO}/commits/${branch}`, '--jq', '.sha']).catch(() => '')).trim();
  mainState = {
    branch, sha: mainSha, failing: failingChecks(checks.check_runs),
    passing: [...new Set(all.check_runs.filter((c) => c.status === 'completed' && (c.conclusion === 'success' || c.conclusion === 'skipped' || c.conclusion === 'neutral')).map((c) => c.name))],
    pending: checksPending(all.check_runs, required),
  };
  const waiting = s.runs.filter((r) => r.state === 'repair-queued' && r.pr);
  let ranked = waiting.map((r) => r.issue);
  if (!mainFailing.length && !held.length && waiting.length > 1) {
    const files = async (n: number) => (await apiAll<{ filename: string }>(`pulls/${n}/files`)).map((f) => f.filename);
    const open = (await api<{ number: number }[]>('pulls?state=open&per_page=50')).slice(0, 30);
    const openPrs = [];
    for (const p of open) openPrs.push({ number: p.number, files: await files(p.number).catch(() => []) });
    const cands = [];
    for (const r of waiting) {
      const blocking = await api<GhIssue[]>(`issues/${r.issue}/dependencies/blocking?per_page=100`).catch(() => [] as GhIssue[]);
      cands.push({ issue: r.issue, pr: r.pr!, files: openPrs.find((p) => p.number === r.pr)?.files ?? [], blocks: blocking.filter((b) => b.state === 'open').length,
        rank: await api<GhIssue>(`issues/${r.issue}`).then((i) => nextRank(i.labels.map((l) => l.name))).catch(() => Infinity) });
    }
    ranked = rankRepairs(cands, openPrs);
  }
  let turn = repairTurn({ holders: held, mine, ranked, mainFailing });
  if (turn.take !== null) {
    await labels(turn.take, [REPAIR_LABEL], []);
    held = await holders();
    turn = repairTurn({ holders: held, mine, ranked, mainFailing });
  }
  // A lock this host took in a race it lost goes back.
  for (const r of s.runs) {
    if (held.length > 1 && held.includes(r.issue) && r.issue !== Math.min(...held)) { await labels(r.issue, [], [REPAIR_LABEL]); r.repairing = false; }
    if (turn.allow === r.issue && !r.repairing) { r.repairing = true; note(s, r.issue, 'its turn in the repair queue: the agent fixes this PR while the others wait'); }
  }
  repairAllow = turn.allow;
  if (turn.why !== (s.repairWhy ?? '')) { s.repairWhy = turn.why; if (turn.why && waiting.length) note(s, null, `repair queue: ${turn.why}`); }
}
async function releaseRepair(s: State, r: Run, why: string) {
  await labels(r.issue, [], [REPAIR_LABEL]);
  r.repairing = false;
  note(s, r.issue, `left the repair queue (${why}); the next failing PR can be fixed`);
}

/* ---------- the autopilot ---------- */
/** An issue key for an issue the orchestrator opens, from the repo's own key script when it has one. */
async function newKey(prefix: string): Promise<string | null> {
  const script = join(CHECKOUT, 'scripts', 'agent', 'next-key.sh');
  if (!existsSync(script)) return null;
  const out = await run$('bash', [script, prefix], { cwd: CHECKOUT }).then((x) => x.stdout.trim()).catch(() => '');
  return new RegExp(`^${prefix}-\\d+$`).test(out) ? out : null;
}

/** One issue to stabilize a check that keeps flaking, queued for an agent. */
async function openFlakyIssue(s: State, check: string) {
  const open = await api<GhIssue[]>(`issues?state=open&labels=${encodeURIComponent(FLAKY_LABEL)}&per_page=50`).catch(() => [] as GhIssue[]);
  (s.flakyReported ??= {})[check] = Date.now();
  if (open.some((i) => i.title.includes(`\`${check}\``))) return;
  const key = await newKey('ENG');
  const title = `${key ? key + ': ' : ''}Stabilize the flaky CI check \`${check}\``;
  const made = JSON.parse(await gh(['api', `repos/${REPO}/issues`, '-f', `title=${title}`, '-f', `body=${flakyIssueBody(check, s.flakes ?? [], REPO!)}`, '-f', `labels[]=${FLAKY_LABEL}`, '-f', `labels[]=${QUEUED_LABEL}`])) as { number: number };
  note(s, made.number, `opened to stabilize the flaky check ${check}, queued for an agent`);
}

/**
 * The main fixer. One host at a time (the open mc:main-fix issue is the lock): when the default branch has been red
 * past the grace period, a fixer agent opens a PR on a fresh branch; a red PR goes back to it; the maintainer merges it.
 */
async function mainFixer(s: State, cfg: ReturnType<typeof loadConfig>) {
  const m = mainState;
  if (!m.sha) return;
  s.mainRedSince = m.failing.length ? s.mainRedSince ?? Date.now() : null;
  // A red default branch right after this host merged a PR: say so on that PR's issue, once.
  if (m.failing.length && s.lastMerge && !s.lastMerge.flagged && s.lastMerge.sha === m.sha) {
    s.lastMerge.flagged = true;
    await comment(s.lastMerge.issue, `**${m.branch} went red right after the orchestrator merged PR #${s.lastMerge.pr}** (${m.failing.join(', ')}). Auto-merge waits until ${m.branch} is green, and the main fixer takes over if it stays red.`).catch(() => undefined);
  }
  const f = s.mainFix ?? null;
  const locks = (await api<(GhIssue & { body: string | null })[]>(`issues?state=open&labels=${encodeURIComponent(MAIN_FIX_LABEL)}&per_page=20`)).filter((i) => !i.pull_request);
  let fixPr: Parameters<typeof mainFixStep>[0]['fixPr'] = null;
  if (f?.pr) {
    const p = await api<{ number: number; state: string; merged_at: string | null; head: { sha: string } }>(`pulls/${f.pr}`);
    let ci: { ok: boolean; failing: string[] } | null = null;
    if (p.state === 'open') {
      const runs = { check_runs: await checkRuns(p.head.sha) };
      ci = !runs.check_runs.length || runs.check_runs.some((c) => c.status !== 'completed') ? null : { ok: !failingChecks(runs.check_runs).length, failing: failingChecks(runs.check_runs) };
    }
    fixPr = { number: p.number, state: p.merged_at ? 'merged' : p.state === 'open' ? 'open' : 'closed', ci };
  } else if (f && !alive(f.pid)) {
    // The fixer may have opened its PR: find it by branch.
    const prs = await api<{ number: number }[]>(`pulls?state=all&head=${encodeURIComponent(REPO!.split('/')[0] + ':' + f.branch)}&per_page=5`).catch(() => []);
    if (prs[0]) { f.pr = prs[0].number; return; }
  }
  const a = mainFixStep({
    failing: m.failing, mainSha: m.sha, redSince: s.mainRedSince ?? null, now: Date.now(), graceMinutes: cfg.autopilot?.mainGraceMinutes ?? 10,
    fix: f, fixAlive: alive(f?.pid ?? null), fixPr, otherHostFixing: locks.some((i) => i.number !== f?.issue), maxRounds: cfg.maxFixRounds,
  });
  const why = a.do === 'none' ? a.why ?? '' : a.do;
  if (why !== s.mainFixWhy) { s.mainFixWhy = why; if (why && m.failing.length) note(s, f?.issue ?? null, `main fixer: ${why}`); }
  if (a.do === 'clear') {
    if (f?.issue) { await comment(f.issue, `${m.branch} is green again. Closing.`).catch(() => undefined); await gh(['api', '-X', 'PATCH', `repos/${REPO}/issues/${f.issue}`, '-f', 'state=closed']).catch(() => undefined); }
    if (f?.dir) await run$('git', ['-C', CHECKOUT, 'worktree', 'remove', '--force', f.dir]).catch(() => undefined);
    s.mainFix = null;
    note(s, f?.issue ?? null, `main fixer: ${a.why}`);
  } else if (a.do === 'stuck' && f) {
    f.stuck = a.why;
    if (f.issue) await comment(f.issue, `**The main fixer needs you.** ${a.why}\n\nLogs: \`${f.log}\``).catch(() => undefined);
    note(s, f.issue, `main fixer stuck: ${a.why}`);
  } else if (a.do === 'resume' && f?.pr) {
    if (!(await allow(s, cfg, null, 'other'))) return;
    f.rounds += 1;
    const p = claude(f.dir, mainFixResumePrompt(f.pr, a.failing), cfg.claudeArgs, `main-fix-${f.sha.slice(0, 7)}-r${f.rounds}`, f.sessionId);
    f.pid = p.pid; f.log = p.log;
    note(s, f.issue, `main fixer: PR #${f.pr} fails ${a.failing.join(', ')}; sent back to the fixer (round ${f.rounds})`);
  } else if (a.do === 'start') {
    if (!(await allow(s, cfg, null, 'other'))) return;
    const sha7 = m.sha.slice(0, 7);
    const issue = JSON.parse(await gh(['api', `repos/${REPO}/issues`, '-f', `title=${m.branch} is red: ${a.checks.join(', ')}`, '-f', `body=${MC_MARK}\nThe checks ${a.checks.map((c) => '`' + c + '`').join(', ')} fail on \`${m.branch}\` at ${m.sha}, so every open PR inherits the failure and the repair queue holds. The orchestrator on ${HOST} started a fixer agent; its PR will close this issue. ${Owner()} merges it.`, '-f', `labels[]=${MAIN_FIX_LABEL}`])) as { number: number };
    // Two hosts may open one at once: the lowest number keeps the lock.
    const again = (await api<GhIssue[]>(`issues?state=open&labels=${encodeURIComponent(MAIN_FIX_LABEL)}&per_page=20`)).filter((i) => !i.pull_request).map((i) => i.number);
    if (losesMainFixLock(issue.number, again)) { await gh(['api', '-X', 'PATCH', `repos/${REPO}/issues/${issue.number}`, '-f', 'state=closed', '-f', 'state_reason=not_planned']).catch(() => undefined); return; }
    const branch = `mc/fix-main-${sha7}`;
    const dir = join(HOME, 'worktrees', `fix-main-${sha7}`);
    await run$('git', ['-C', CHECKOUT, 'fetch', '-q', 'origin', m.branch]);
    await run$('git', ['-C', CHECKOUT, 'worktree', 'add', '-f', '-B', branch, dir, `origin/${m.branch}`]);
    const p = claude(dir, mainFixPrompt({ repo: REPO!, base: m.branch, sha: m.sha, checks: a.checks, issue: issue.number, branch }), cfg.claudeArgs, `main-fix-${sha7}`);
    s.mainFix = { issue: issue.number, sha: m.sha, checks: a.checks, branch, dir, pid: p.pid, log: p.log, sessionId: null, pr: null, rounds: 0, since: new Date().toISOString() };
    note(s, issue.number, `main fixer: ${m.branch} is red (${a.checks.join(', ')}); started a fixer agent on ${branch}`);
  }
  if (s.mainFix && !s.mainFix.sessionId) s.mainFix.sessionId = parseSessionId(readLog(s.mainFix.log));
}

/** Merge a ready PR on its own when every safeguard holds (agents.autoMerge; app code only). */
async function autoMerge(s: State, r: Run, o: Observation, cfg: ReturnType<typeof loadConfig>) {
  const pr = o.pr!;
  const p = await api<{ head: { ref: string; sha: string }; labels: { name: string }[] }>(`pulls/${pr.number}`);
  const issue = await api<GhIssue>(`issues/${r.issue}`);
  const files = (await apiAll<{ filename: string; previous_filename?: string }>(`pulls/${pr.number}/files`)).flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);
  const verdict = mergeCheck({
    enabled: true, state: r.state, reviewedSha: r.reviewedSha, headSha: p.head.sha, headBranch: p.head.ref, ci: o.ci, behind: !!o.behind, conflict: !!o.conflict,
    labels: [...p.labels, ...issue.labels].map((l) => l.name), files, protect: autoMergeProtect(cfg.autoMerge), peNotes: r.peNotes?.length ?? 0,
    main: { failing: mainState.failing, pending: mainState.pending },
  });
  if (!verdict.merge) {
    if (r.mergeWhy !== verdict.why) { r.mergeWhy = verdict.why; note(s, r.issue, `not merging PR #${pr.number} on its own: ${verdict.why}`); }
    return;
  }
  try {
    const res = JSON.parse(await gh(['api', '-X', 'PUT', `repos/${REPO}/pulls/${pr.number}/merge`, '-f', 'merge_method=merge', '-f', `sha=${p.head.sha}`])) as { sha: string };
    s.lastMerge = { pr: pr.number, issue: r.issue, sha: res.sha, at: Date.now() };
    // The default branch changed: wait for its checks before the next merge.
    mainState = { ...mainState, sha: res.sha, pending: true };
    await comment(r.issue, `**Merged PR #${pr.number}.** All three reviewers passed this commit, every check was green, it was up to date with ${mainState.branch}, and it changes no path ${owner()} merges. Add \`${HOLD_LABEL}\` to a PR to keep it for yourself.`).catch(() => undefined);
    note(s, r.issue, `merged PR #${pr.number} (every safeguard held)`);
  } catch (e) {
    note(s, r.issue, `couldn't merge PR #${pr.number}: ${(e as Error).message.split('\n')[0]}`);
  }
}

async function heartbeat(s: State, cfg: ReturnType<typeof loadConfig>, queue: { issue: number; key: string; waitingOn: number[] }[]) {
  const status: OrchestratorStatus = {
    host: HOST, at: new Date().toISOString(), intervalSeconds: wait, maxParallel: cfg.maxParallel,
    agents: s.runs.map((r) => ({ issue: r.issue, key: r.key, name: r.name, state: r.state, round: r.round, pr: r.pr, since: r.since, note: r.note })),
    queue: queue.map((q) => ({ issue: q.issue, key: q.key, waitingOn: q.waitingOn })),
    log: s.log.slice(0, 25),
    ...(s.statusIssue ? { issue: s.statusIssue } : {}), restartable: SUPERVISED, ...(s.holdStarts ? { startsOnHold: true } : {}),
  };
  const fingerprint = JSON.stringify({ ...status, at: '', intervalSeconds: 0 });
  changed = fingerprint !== s.lastStatus;
  // Write when something changed, and at least every two intervals so Mission Control sees we're alive.
  if (fingerprint === s.lastStatus && Date.now() - s.lastStatusAt < 2 * wait * 1000 - 5000) return;
  const human = [
    'This issue is the heartbeat of the Mission Control orchestrator. Leave it open; the orchestrator rewrites it every few minutes.',
    '',
    `**Host:** ${status.host} · **Last check:** ${status.at} · **Agents:** ${status.agents.length}/${status.maxParallel} · **Queued:** ${status.queue.length}${s.holdStarts ? ' · **Starts on hold** (comment `resume` to start queued issues again)' : ''}`,
    '',
    '| Issue | Agent | State | Round | PR |', '|---|---|---|---|---|',
    ...status.agents.map((a) => `| #${a.issue} ${a.key} | ${a.name} | ${AGENT_STATES[a.state].label} | ${a.round} | ${a.pr ? '#' + a.pr : ''} |`),
  ].join('\n');
  const body = encodeStatus(status, human);
  if (!s.statusIssue) {
    // Each host keeps its own heartbeat issue: the open mc:orchestrator issue whose status names this host.
    const found = await api<(GhIssue & { body: string | null })[]>(`issues?state=open&labels=${encodeURIComponent(STATUS_LABEL)}&per_page=20`);
    s.statusIssue = ownStatusIssue(found.filter((i) => !i.pull_request).map((i) => ({ number: i.number, host: decodeStatus(i.body)?.host ?? null })), HOST);
  }
  if (s.statusIssue) await gh(['api', '-X', 'PATCH', `repos/${REPO}/issues/${s.statusIssue}`, '-f', `body=${body}`]);
  else s.statusIssue = (JSON.parse(await gh(['api', `repos/${REPO}/issues`, '-f', `title=Mission Control orchestrator (heartbeat) · ${HOST}`, '-f', `body=${body}`, '-f', `labels[]=${STATUS_LABEL}`])) as { number: number }).number;
  s.lastStatus = fingerprint; s.lastStatusAt = Date.now();
}

/* ---------- one orchestrator per repo and host ---------- */
// A service restart (systemd KillMode=process) or a second terminal can leave an older orchestrator running on the
// same state file. Two of them start duplicate runs and overwrite each other's state, so the newest one wins:
// it stops the older one on start, and an orchestrator that finds another's pid in the file exits.
const PID_FILE = join(HOME, 'orchestrator.pid');
const ownerPid = () => { try { return Number(readFileSync(PID_FILE, 'utf8').trim()) || null; } catch { return null; } };
async function takeOver() {
  mkdirSync(HOME, { recursive: true });
  const old = ownerPid();
  if (old && old !== process.pid && alive(old)) {
    if (ONCE) { console.error(`An orchestrator (pid ${old}) is already running on this state; --once would race it.`); process.exit(1); }
    console.warn(`Stopping the older orchestrator (pid ${old}) on this state.`);
    try { process.kill(old, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 20 && alive(old); i++) await new Promise((r) => setTimeout(r, 500));
    if (alive(old)) try { process.kill(old, 'SIGKILL'); } catch { /* already gone */ }
  }
  writeFileSync(PID_FILE, String(process.pid));
}
function stillOwner() {
  if (ownerPid() === process.pid) return true;
  console.warn('A newer orchestrator took over this state; exiting.');
  return false;
}

/* ---------- main loop ---------- */
/** Waits `seconds`, but checks again sooner, at the base interval, when an agent, reviewer or scribe it started has
 * exited. That needs no GitHub call, so a slowed-down host still reacts to finished work within a minute. */
async function sleepUntilDue(s: State, seconds: number) {
  const pids = [...s.runs.flatMap((r) => [r.pid, ...Object.values(r.reviews).map((v) => v?.pid ?? null)]), s.scribe?.pid ?? null]
    .filter((p): p is number => alive(p));
  for (let left = seconds; left > 0; left -= INTERVAL) {
    await new Promise((r) => setTimeout(r, Math.min(left, INTERVAL) * 1000));
    if (pids.some((p) => !alive(p))) { wait = INTERVAL; return; }
  }
}

/**
 * Why this orchestrator should exit now so its supervisor starts the latest one, or null. The maintainer can ask by commenting
 * "restart" on this host's heartbeat issue (or with Mission Control's Restart button); a merge to main that changes
 * the orchestrator's code restarts it by itself. Running agents and reviewers carry on (KillMode=process).
 */
async function restartWanted(s: State): Promise<string | null> {
  if (s.statusIssue) {
    const key = `restart:${s.statusIssue}`;
    const cs = await apiAll<RawComment>(`issues/${s.statusIssue}/comments`);
    const seen = s.seen[key];
    s.seen[key] = Math.max(seen ?? 0, ...cs.map((c) => c.id));
    for (const c of seen === undefined ? [] : cs.filter((x) => x.id > seen)) {
      const cmd = startsCommand(c.body);
      if (!cmd || (cmd === 'hold') === !!s.holdStarts) continue;
      s.holdStarts = cmd === 'hold';
      await comment(s.statusIssue, s.holdStarts
        ? `${HOST} starts no agents on queued issues until someone comments \`resume\` here. Work already under way carries on: fixes, reviews, merges and the main fixer.`
        : `${HOST} starts agents on queued issues again.`);
      note(s, null, s.holdStarts ? 'starts on hold: queued issues wait until "resume" on the heartbeat issue' : 'starts resumed');
    }
    const asked = seen === undefined ? undefined : cs.find((c) => c.id > seen && wantsRestart(c.body));
    if (asked) {
      if (!SUPERVISED) await comment(s.statusIssue, `${HOST} runs without a supervisor that would start it again, so it can't restart itself. Restart it in its terminal.`);
      else {
        await comment(s.statusIssue, `Restarting ${HOST} now, as asked. It updates to the latest orchestrator and is back within a minute or two; running agents carry on.`);
        return 'asked on the heartbeat issue';
      }
    }
  }
  if (SUPERVISED && startedSha) {
    await run$('git', ['-C', SELF, 'fetch', '-q', 'origin', 'main'], { timeout: 60_000 });
    const head = (await run$('git', ['-C', SELF, 'rev-parse', 'origin/main'])).stdout.trim();
    if (head && head !== startedSha) {
      const files = (await run$('git', ['-C', SELF, 'diff', '--name-only', startedSha, head])).stdout.split('\n').filter(Boolean);
      // Once per head: if the supervisor's update didn't take (a local change in the checkout), don't loop.
      if (codeChanged(files) && s.restartedFor !== head) { s.restartedFor = head; return `the orchestrator changed on main (${head.slice(0, 7)})`; }
    }
  }
  return null;
}

async function main() {
  await gh(['auth', 'status']).catch(() => { console.error('Sign in to GitHub first: gh auth login'); process.exit(1); });
  await run$('claude', ['--version']).catch(() => { console.error('Claude Code is not on PATH. Install it first.'); process.exit(1); });
  await ensureLabels();
  const cfg = loadConfig();
  console.log(`Mission Control orchestrator for ${REPO} in ${CHECKOUT} on host ${HOST}: up to ${cfg.maxParallel} agents, effort ${cfg.effort}, model ${cfg.model ?? 'default'}. Checking every ${INTERVAL}s, slowing to ${MAX_INTERVAL}s while nothing changes. State and logs: ${HOME}`);
  await takeOver();
  startedSha = (await run$('git', ['-C', SELF, 'rev-parse', 'HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
  if (untrustedCheckout()) console.warn(`\n⚠ ${TRUST_HELP} Until then no agents start.\n`);
  for (;;) {
    if (!stillOwner()) process.exit(0);
    const s = load();
    changed = true;
    try { await tick(s); } catch (e) { note(s, null, `check failed: ${(e as Error).message.split('\n')[0]}`); }
    if (!stillOwner()) process.exit(0);
    const why = ONCE ? null : await restartWanted(s).catch((e) => { note(s, null, `restart check failed: ${(e as Error).message.split('\n')[0]}`); return null; });
    if (why) note(s, null, `restarting to pick up the latest orchestrator: ${why}`);
    save(s);
    if (why) process.exit(0); // the supervisor starts the updated one
    if (ONCE) break;
    wait = nextInterval(wait, changed, INTERVAL, MAX_INTERVAL);
    await sleepUntilDue(s, wait);
  }
}
void main();
