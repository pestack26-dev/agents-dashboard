/**
 * Mission Control orchestrator: runs on a machine next to the repository checkout (a laptop, or an agent host).
 *
 *   npm run orchestrator -- --repo acme/shop --checkout ~/Code/shop [--host dev-mac] [--queue dana] [--issues mine] [--max-parallel 3]
 *
 * Several hosts (a laptop and a cloud VM, say) can run it for the same repo: they share one queue,
 * the repo's start command (its claim) decides who takes an issue, and each host has its own heartbeat issue.
 *
 * Every check (default 60 s) it:
 *  1. reads issues the maintainer queued from Mission Control (label mc:queued, or mc:queued:<name> with --queue <name>) and holds each one until every
 *     "blocked by" issue is closed and it has no open sub-issues;
 *  2. starts unblocked issues while agent slots are free, using the repo's own start command
 *     (worktree, branch, claim) and a headless Claude Code agent;
 *  3. watches every agent: stalls, crashes, a finish without a PR;
 *  4. gives every new PR head commit, its own agents' and every other open PR's (outside.ts), three fresh adversarial reviewers (product spec, UI against
 *     the design, code), posts their verdicts, and sends blocking findings and CI failures back to
 *     the author for up to maxFixRounds rounds before handing the issue to the maintainer;
 *  5. publishes a heartbeat to this host's mc:orchestrator issue, which Mission Control shows.
 *
 * It talks to GitHub through the `gh` CLI, or to GitLab through `glab` (--repo gitlab:group/project), signed in as you.
 * It never merges anything unless agents.autoMerge is on.
 */
import { parseConfigs, privateConfig } from '../server/configs';
import { merge } from '../shared/config';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { forgeFromRemote, parseRepoRef, remoteParts, prRef, setForge, forge as words, type ForgeKind } from '../shared/forge';
import type { Forge, ForgePull, OpenPull } from './forge';
import { githubForge } from './forge-github';
import { gitlabForge } from './forge-gitlab';
import { trustedForge } from './trust';
import {
  AGENT_STATES, Owner, agentThread, PAUSED_LABEL, isQueueName, mergeStatuses, queueLabel, REPAIR_LABEL, REVIEW_KINDS, STATUS_LABEL, decodeStatus, encodeStatus, issueRunSettings, owner, owners, setOwnerName,
  type AgentState, type AgentsConfig, type OrchestratorStatus, type ReviewKind,
} from '../shared/agents';
import { AUTO_PROCEED_PROTECT, BUSY, autoProceed, startRemoves, hostMaxParallel, requestNote, behindPrs, freeSlots, DEFAULT_BUDGET, LIMIT_RESUME_PROMPT, reopenFailed, reviewsToRun, refundReview, chargeLaunches, failingChecks, holdExpired, rankRepairs, repairTurns, nextInterval, overBudget, lostClaim, noWorktreeSlot, nextRank, fastLane, givesUpLock, usageLimit, openQuestion, ownStatusIssue, withEffort, withModel, authorArgs, parseResult, parseSessionId, parseStartOutput, parseVerdict, pickStarts, dispatchCandidates, ejectedFromQueue, queueRuns, failedQueueJobs, type QueueJob, checkBuckets, closingPr, codeChanged, pinnedCommit, inSystemService, prCi, runPr, step, wantsRestart, startsCommand, type Action, type Observation, type Run } from './plan';
import { RESERVE_LIMIT, accountOf, authEnv, freshTokens, logTag, markLimited, nextAccount, parseAccounts, spentUntil, type TokenState } from './tokens';
import { GRAPH_OFF_LINE, collect, graphTrialOff, prune } from './usage';
import { summarize, type RunUsage, type UsageSummary } from '../shared/usage';
import { CLAIM_REFRESH_MS, REREVIEW_LABEL, REVIEWS_CONTEXT, REVIEW_SLOTS, RELEASED, SIGNED_OUT_MS, headsSeen, namedIssue, outsideCandidates, outsideRoom, readStatuses, reviewEnv, reviewState, signedOut, statusText, type Heads, type OutsideReview, type ReviewState } from './outside';
import { MC_MARK, answeredNote, appendDecisions, commentAuthor, commentedNote, contextPack, isHuman, parseDecisions, scribePrompt, type Comment, type Decision, type DecisionInput } from './context';
import { availableSkills, missingSkills, skillTools, unusedSkills } from './skills';
import { aliveAs, isOrchestrator, isRun } from './proc';
import { DEFAULT_REVIEWERS, REVIEWER_DENY, REVIEWER_TOOLS, authorPrompt, reviewComment, reviewerPrompt } from './reviewers';
import { assignmentLapsed, hostSettings, isWanted, poolHosts, wantedHosts } from '../shared/hosts';
import { describeScope, inScope, issueOwners, resolveScope, type IssueScope } from './scope';
import { answers, listen, notify, slackApi, slackOn, takeTokens, type Notice, type Waiting } from './slack';
import { MERGE_LABEL, mergeLabelCheck, autoMergeProtect, FLAKY_LABEL, checksPending, requiredRuns, HOLD_LABEL, MAIN_FIX_LABEL, flakyIssueBody, mainFixPrompt, mainFixResumePrompt, mainFixStep, losesMainFixLock, mergeCheck, recordFlakes, type Flake, type MainFix } from './autopilot';

const run$ = promisify(execFile);

/* ---------- options ---------- */
const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def; };
const CHECKOUT = resolve((opt('checkout', process.cwd()) as string).replace(/^~(?=\/|$)/, homedir()));
/** owner/name (GitHub) or gitlab:group/project (GitLab); without --repo, the checkout's origin remote says which. */
const REF = (() => {
  const given = opt('repo');
  if (given) return parseRepoRef(given);
  try { const r = forgeFromRemote(execFileSync('git', ['-C', CHECKOUT, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); return r && { kind: r.kind, repo: r.repo }; } catch { return null; }
})();
const REPO = REF?.repo;
const KIND: ForgeKind = REF?.kind ?? 'github';
setForge(KIND);
const INTERVAL = Number(opt('interval', '60'));
const ONCE = argv.includes('--once');
/** This orchestrator's own checkout (Mission Control's repo), and whether a supervisor restarts it when it exits: systemd sets
 * INVOCATION_ID (a cloud agent host's systemd service, say, whose start updates both checkouts to main). */
const SELF = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUPERVISED = !!process.env.INVOCATION_ID || argv.includes('--self-update') || underSystemService();
/**
 * --pin <file>: a file in the repository the agents work on that names the orchestrator commit its hosts run. A supervised
 * host then follows that file instead of this repository's main, so a merge here runs nowhere until that repo takes it.
 */
const PIN = argv.includes('--pin') ? opt('pin') ?? '' : undefined;
if (PIN !== undefined && (!PIN || PIN.startsWith('-'))) { console.error('--pin needs a file path in the repository, such as mission-control/commit.'); process.exit(1); }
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
/** Overrides the repo's agents.maxParallel on this host only (agents.hostMaxParallel, if it names this host, wins). */
const MAX_PARALLEL = opt('max-parallel') ? Number(opt('max-parallel')) : undefined;
/**
 * --queue <name>: this host reads only the label mc:queued:<name>, which no other host reads, and does only that work.
 * It leaves the jobs hosts share (auto-dispatch, main fixer, flaky-check issues, syncing and reviewing other PRs) to them.
 */
const QUEUE = opt('queue');
const OWN_QUEUE = argv.includes('--queue');
const QUEUE_LABEL = queueLabel(QUEUE);
/** --all-reviews: this host runs all three reviewers on every new commit of its PRs, whatever agents.fewerReviews says for the repo. */
const ALL_REVIEWS = argv.includes('--all-reviews');
/** --merge-label: this host puts mc:merge on its own PRs once they are ready, for a merge queue that reads that label (Mergify). */
const ADD_MERGE_LABEL = argv.includes('--merge-label');
if (ADD_MERGE_LABEL && !ALL_REVIEWS) {
  console.error('--merge-label needs --all-reviews: it only labels a PR whose three reviews all ran on its latest commit.'); process.exit(1);
}
if (ADD_MERGE_LABEL && KIND !== 'github') {
  console.error('--merge-label works on GitHub only.'); process.exit(1);
}
if (OWN_QUEUE && !isQueueName(QUEUE)) {
  console.error('--queue needs a name of lowercase letters, digits and dashes, at most 30 characters, such as --queue dana.'); process.exit(1);
}
/** Whose issues this host works on (scope.ts): all, mine, or logins. Wins over the repo's agents.issueScope. */
const ISSUES_FLAG = opt('issues');
if (argv.includes('--issues') && (!ISSUES_FLAG?.trim() || ISSUES_FLAG.startsWith('--'))) {
  console.error('--issues needs all, mine, or logins such as alice,bob.'); process.exit(1); // never fall back to everyone's issues
}
/** The login this host's gh or glab is signed in as, read once at start (for the scope "mine"). */
let ME: string | null = null;
/** Slack's tokens, taken out of the environment before any agent starts. */
const SLACK = takeTokens();
/** agents.slack from the last check, for answers that arrive in between. */
let slackCfg: AgentsConfig['slack'];
/** Logins whose comments count without write access (agents.trustedCommenters), from the last config read. */
let TRUSTED: string[] = [];
if (!REPO || (MAX_PARALLEL !== undefined && !(MAX_PARALLEL >= 0))) {
  console.error('Usage: npm run orchestrator -- --repo owner/name|gitlab:group/project [--checkout path] [--host name] [--queue name] [--all-reviews [--merge-label]] [--issues all|mine|login,…] [--max-parallel n] [--pin file] [--interval 60] [--max-interval 300] [--once]'); process.exit(1);
}

const HOME = join(homedir(), '.mission-control', REPO.replaceAll('/', '__'));
const LOGS = join(HOME, 'logs');
const STATE_FILE = join(HOME, 'state.json');
/** Tokens and cost of this host's finished runs (usage.ts), kept apart from the state so the state stays small. */
const USAGE_FILE = join(HOME, 'usage.json');
/** usage.json's format: version 2 adds graph lookups per run, so an older file is read again from the logs. */
const USAGE_VERSION = 2;
/** agents.graphTrial, as last loaded. */
let GRAPH_TRIAL = false;
/** The environment variable that turns the repo's code graph off for a run (agents.graphTrialEnv). */
let GRAPH_ENV = 'MC_CODE_GRAPH';
mkdirSync(LOGS, { recursive: true });
/** The code host. Its comment lists hold only comments by people who may write to the repository (trust.ts). */
const forge = trustedForge<Forge>(KIND === 'gitlab' ? gitlabForge(REPO, CHECKOUT, HOME) : githubForge(REPO, CHECKOUT), {
  extra: () => TRUSTED, me: () => ME,
  ignored: (c, n) => console.log(`#${n}: ignored a comment by ${c.user?.login ?? 'a deleted account'}, who can't write to this repository (agents.trustedCommenters can allow it).`),
});

/**
 * This host's Claude accounts (tokens.ts): MC_CLAUDE_TOKENS, else the AWS secret MC_CLAUDE_TOKENS_SECRET_ID names
 * (read once at start with the host's own AWS sign-in; restart the orchestrator after changing it). None: the
 * host's own Claude sign-in, as before.
 *
 * A host whose launcher puts its token secret or file in CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY as it is (an
 * agent host's service, say) needs no change: when that value holds several tokens, they are the accounts.
 */
function claudeAccounts(): ReturnType<typeof parseAccounts> {
  const direct = parseAccounts(process.env.MC_CLAUDE_TOKENS);
  const id = process.env.MC_CLAUDE_TOKENS_SECRET_ID;
  if (direct.tokens.length) return direct;
  if (!id) {
    const inherited = parseAccounts(process.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY);
    return inherited.tokens.length > 1 ? inherited : { tokens: [], reserve: null };
  }
  try {
    return parseAccounts(execFileSync('aws', ['secretsmanager', 'get-secret-value', '--secret-id', id, '--query', 'SecretString', '--output', 'text'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }));
  } catch (e) {
    console.error(`Could not read the Claude tokens from the secret ${id}: ${String((e as { stderr?: string }).stderr ?? e).trim().split('\n')[0]}. Using this host's own Claude sign-in.`);
    return { tokens: [], reserve: null };
  }
}
/** RESERVE: the place of the reserve account, used last and only up to RESERVE_LIMIT of its limit (tokens.ts). */
const { tokens: CLAUDE_TOKENS, reserve: RESERVE } = claudeAccounts();
if (CLAUDE_TOKENS.length) console.log(`Claude accounts on this host: ${CLAUDE_TOKENS.length}${RESERVE === null ? '' : `, the last one in reserve (used up to ${RESERVE_LIMIT * 100}%)`}.`);
let accounts: TokenState = freshTokens();
const ACCOUNTS = () => accounts;

/**
 * The repo's agent settings, from origin/main rather than whatever branch the main checkout happens to be on:
 * an older feature branch there would otherwise silently drop claudeArgs (and with it every allowed tool).
 */
let configWarned = '';
/** The repository's default branch, as the checkout's origin says (main when it doesn't say). */
const BASE = (() => {
  try { return execFileSync('git', ['-C', CHECKOUT, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^origin\//, '') || 'main'; } catch { return 'main'; }
})();
/** Where a repository keeps its Mission Control config: GitLab repos may use .gitlab/ instead of .github/. */
const CONFIG_FILES = KIND === 'gitlab' ? ['.gitlab/control-center.json', '.github/control-center.json'] : ['.github/control-center.json'];
/** The repo's agent settings with this host's private config on top (configs/OWNER__NAME.json, never committed). */
function readAgentsConfig(): AgentsConfig | undefined {
  const own = repoAgentsConfig();
  try {
    const mine = privateConfig(SELF, REPO!, parseConfigs(process.env.MC_CONFIGS))?.agents;
    return mine ? merge(own ?? { dispatch: true }, mine) : own;
  } catch (e) {
    const why = (e as Error).message;
    if (why !== configWarned) { configWarned = why; console.warn(`[orchestrator] ${why} Using the repository's own settings.`); }
    return own;
  }
}
function repoAgentsConfig(): AgentsConfig | undefined {
  const parse = (txt: string) => (JSON.parse(txt) as { agents?: AgentsConfig }).agents;
  try {
    execFileSync('git', ['-C', CHECKOUT, 'fetch', '-q', 'origin', BASE], { stdio: 'ignore', timeout: 30_000 });
  } catch { /* offline: use the last fetched origin/main */ }
  for (const f of CONFIG_FILES) {
    try {
      const a = parse(execFileSync('git', ['-C', CHECKOUT, 'show', `origin/${BASE}:${f}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      if (a) return a;
    } catch { /* no origin/main or no config there: try the next, then the working tree */ }
  }
  const p = CONFIG_FILES.map((f) => join(CHECKOUT, f)).find((x) => existsSync(x));
  const a = p ? parse(readFileSync(p, 'utf8')) : undefined;
  const why = !a ? `no "agents" block in ${CONFIG_FILES[0]}` : !a.claudeArgs ? `no agents.claudeArgs in ${CONFIG_FILES[0]}` : '';
  if (why && why !== configWarned) { configWarned = why; console.warn(`[orchestrator] ${why} (origin/${BASE} or ${CHECKOUT}); agents run with only --permission-mode acceptEdits and no allowed commands.`); }
  return a;
}

/** The repo's own scripts/agent/start.sh, or Mission Control's template when the repo has none. */
function defaultStart(): string {
  return existsSync(join(CHECKOUT, 'scripts/agent/start.sh')) ? 'scripts/agent/start.sh {n}' : `'${join(SELF, `templates/agent/${KIND === 'gitlab' ? 'start-gitlab.sh' : 'start.sh'}`)}' {n}`;
}

function loadConfig(): Required<Pick<AgentsConfig, 'maxParallel' | 'start' | 'claudeArgs' | 'maxFixRounds' | 'stallMinutes' | 'decisionsFile' | 'effort'>> & AgentsConfig {
  const a = readAgentsConfig() ?? { dispatch: true };
  setOwnerName(a.ownerName);
  TRUSTED = a.trustedCommenters ?? [];
  GRAPH_TRIAL = a.graphTrial === true;
  GRAPH_ENV = a.graphTrialEnv || 'MC_CODE_GRAPH';
  const slots = hostSettings(HOST, a.hosts).maxParallel;
  const c = { maxParallel: 3, start: defaultStart(), claudeArgs: ['--permission-mode', 'acceptEdits'], maxFixRounds: 2, stallMinutes: 30, decisionsFile: 'docs/product/decisions.md', effort: 'high', ...a };
  // Every author run gets the effort level (default high) and the model, if set, unless claudeArgs already sets them.
  return { ...c, ...(ALL_REVIEWS ? { fewerReviews: false } : {}), claudeArgs: withModel(withEffort(c.claudeArgs, c.effort), c.model), maxParallel: hostMaxParallel({ host: HOST, flag: MAX_PARALLEL, perHost: { ...a.hostMaxParallel, ...(slots === undefined ? {} : { [HOST]: slots }) }, repo: c.maxParallel }) };
}

/** This host's scope for this check: the --issues flag, else agents.issueScope, else every issue. */
let lastScope = '';
function scopeNow(cfg: AgentsConfig, s?: State): IssueScope {
  const scope = resolveScope(ISSUES_FLAG ?? cfg.issueScope, ME);
  const said = describeScope(scope);
  if (s && said !== lastScope) { if (lastScope) note(s, null, `now working on ${said}`); lastScope = said; }
  return scope;
}

/** Whether this host may start the issue, by its mc:host: labels or the repo's assign rules. A host with its own queue was chosen by that queue's label. */
const mayStart = (cfg: AgentsConfig, labels: string[]): boolean =>
  OWN_QUEUE || isWanted(wantedHosts(labels, cfg), { host: HOST, tags: hostSettings(HOST, cfg.hosts).tags });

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
  /** With several Claude accounts (tokens.ts): the one new runs use, and when each limited one resets. */
  tokens?: TokenState;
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
  /** What waits for a person and was, or will be, told in Slack (slack.ts). */
  slack?: Notice[];
  /** The default branch's head whose failed required checks were re-run once before it counted as red. */
  mainRerunSha?: string;
  /** Open PRs no run here wrote, that this host reviews or has reviewed (outside.ts), and when it first saw each open PR's head. */
  outside?: OutsideReview[];
  headsSeen?: Heads;
  /** This host's Claude sign-in failed on a review: it takes no PRs from elsewhere until then (ms). */
  outsideOffUntil?: number;
}
const FRESH: State = { runs: [], log: [], statusIssue: null, lastStatus: '', lastStatusAt: 0, blockedNoted: {}, seen: {}, decisionInputs: [], scribe: null, decisionsPR: null, pendingRows: [], unrecorded: null };
const load = (): State => {
  const s = dropOwnComments(existsSync(STATE_FILE) ? { ...FRESH, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) } : { ...FRESH });
  if (CLAUDE_TOKENS.length > 1) accounts = s.tokens ??= freshTokens();
  return s;
};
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
  note(s, null, `Claude's usage limit stopped ${what}. Pausing until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC; then reviews rerun and agents carry on.`);
}
/**
 * Claude's usage limit stopped a run whose log is `log`. With several accounts, that run's account is marked limited
 * and the host moves to the next one that isn't, without pausing; the runs the limit stopped start again on it at
 * the next check. The host pauses only when every account is limited (or it has one), until the first reset.
 */
function limitHit(s: State, until: number, what: string, log?: string | null) {
  if (CLAUDE_TOKENS.length < 2) return pause(s, until, what);
  const t = (s.tokens ??= freshTokens());
  const was = t.active < CLAUDE_TOKENS.length ? t.active : 0;
  // A run started before this host had several accounts has no account in its log name. It ran on the host's one
  // sign-in, so it says nothing about which account is limited now: charging it to the active one let three such
  // runs mark all three accounts limited within seconds. It is only resumed, on the active account.
  const account = accountOf(log);
  if (account === null && log) { note(s, null, `Claude's usage limit stopped ${what} on this host's earlier sign-in. It carries on with account ${was + 1} of ${CLAUDE_TOKENS.length}.`); return; }
  markLimited(t, account ?? was, until);
  moveOn(s, was, `Claude's usage limit stopped ${what} on Claude account ${was + 1} of ${CLAUDE_TOKENS.length}`, what);
}
/** After an account was marked limited: carry on with the next one, or pause the host when none is left. */
function moveOn(s: State, was: number, why: string, what: string) {
  const t = (s.tokens ??= freshTokens());
  const next = nextAccount(t, CLAUDE_TOKENS.length, Date.now(), RESERVE);
  t.active = next.index;
  if (next.wait !== null) return pause(s, next.wait, `${what}, and all ${CLAUDE_TOKENS.length} Claude accounts are limited`);
  if (next.index !== was) note(s, null, `${why}. Carrying on with account ${next.index + 1}${next.index === RESERVE ? ' (the reserve)' : ''}.`);
}
/**
 * The reserve account is its owner's past RESERVE_LIMIT. When a run on it reports that much use, the account is set
 * aside until that limit window resets, a running agent is stopped (it is resumed in its own session on another
 * account, or after the pause), and the host carries on elsewhere. Reviewers on it finish: they take minutes.
 */
function reserveGuard(s: State, r: Run, o: Observation) {
  if (RESERVE === null || accountOf(r.log) !== RESERVE) return;
  const t = (s.tokens ??= freshTokens());
  if ((t.limited[RESERVE] ?? 0) > Date.now() && !o.authorAlive) return;
  const until = spentUntil(readLog(r.log));
  if (!until) return;
  markLimited(t, RESERVE, until);
  if (o.authorAlive) { stop(r.pid, r.log); r.limitResume = true; }
  const what = `#${r.issue}'s agent`;
  moveOn(s, RESERVE, `The reserve Claude account reached ${RESERVE_LIMIT * 100}% of its limit, so ${what} left it`, `new runs (the reserve account is at ${RESERVE_LIMIT * 100}%)`);
}
/**
 * Railguard before every Claude run. Over an issue's budget, the issue stops at "needs you" until the maintainer replies by
 * hand; over the host's hourly budget, the host pauses. Returns true when the run may start, and counts it.
 */
/**
 * Whether a Claude run may start, charging it to the budgets. With `charge: false` it only checks: the caller charges
 * the host itself (chargeLaunches) once a run has really started, so a start that never happens costs nothing.
 */
async function allow(s: State, cfg: ReturnType<typeof loadConfig>, r: Run | null, kind: 'author' | 'review' | 'other', cost = 1, sha: string | null = null, charge = true): Promise<boolean> {
  const now = Date.now();
  s.launches = (s.launches ?? []).filter((t) => t > now - 3_600_000);
  const stop = overBudget(r, kind, cost, sha, s.launches, { ...DEFAULT_BUDGET, ...cfg.budget }, now);
  if (stop?.scope === 'host') { pause(s, stop.until ?? now + 15 * 60_000, `new runs: ${stop.why}`); return false; }
  if (stop && r) {
    r.halted = stop.why;
    await setState(s, r, 'needs-you', `Stopped by the loop railguard: ${stop.why}. Nothing more runs on this issue until you reply here by hand; your reply resets its budget.`);
    return false;
  }
  if (!charge) return true;
  s.launches = chargeLaunches(s.launches, cost, now);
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
 * unattended agents in an untrusted checkout get every git, gh/glab and make command refused.
 * A second Claude account set up with CLAUDE_CONFIG_DIR keeps its own record of trusted folders there.
 */
function untrustedCheckout(): boolean {
  try {
    const j = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    // Trusting a folder trusts what is inside it, so a checkout under a trusted folder is trusted too.
    for (let d = CHECKOUT; ; d = dirname(d)) {
      if (j.projects?.[d]?.hasTrustDialogAccepted) return false;
      if (dirname(d) === d) return true;
    }
  } catch { return false; } // no file or an unknown format: don't block, the agents will say what was refused
}
const TRUST_HELP = `Claude Code doesn't trust ${CHECKOUT} yet, so agents there can't run git, ${words().cli} or make. Run \`claude\` in that folder once and accept the trust prompt.`;

/* ---------- the code host (GitHub or GitLab, see forge.ts) ---------- */
const prChecks = async (sha: string) => checkBuckets(await forge.checkRuns(sha));
const comment = (n: number, body: string) => forge.comment(n, `${MC_MARK}\n${body}`);
const labels = (n: number, add: string[], remove: string[]) => forge.labels(n, add, remove);
async function ensureLabels() {
  const want: [string, string, string][] = [
    [QUEUE_LABEL, 'B18CFF', OWN_QUEUE ? `Queued for the orchestrator host with --queue ${QUEUE}` : 'Queued for a Claude agent from Mission Control'],
    [STATUS_LABEL, '62738F', 'Mission Control orchestrator heartbeat'],
    [REPAIR_LABEL, 'FF8A3D', 'The one failing PR whose agent may fix it now (Mission Control repair queue)'],
    [MAIN_FIX_LABEL, 'FF5C7A', 'The default branch is red: the orchestrator is fixing it'],
    [FLAKY_LABEL, 'FFB547', 'A CI check that fails PRs at random (found by the orchestrator)'],
    [HOLD_LABEL, '62738F', 'The orchestrator does not merge this PR on its own'],
    [REREVIEW_LABEL, 'B18CFF', 'Review this PR again on the same commit (Mission Control reviewers)'],
    [PAUSED_LABEL, '62738F', 'Paused by the maintainer: its agent run ends and frees its slot; branch and PR stay'],
    ...Object.keys(AGENT_STATES).map((s) => [`agent-state:${s}`, AGENT_STATES[s as AgentState].attention ? 'FFB547' : '38C6FF', AGENT_STATES[s as AgentState].label] as [string, string, string]),
    ...REVIEW_KINDS.flatMap((k) => (['running', 'pass', 'fail'] as const).map((v) => [`review:${k}:${v}`, v === 'pass' ? '47E0A0' : v === 'fail' ? 'FF5C7A' : 'B18CFF', `${k} reviewer: ${v}`] as [string, string, string])),
  ];
  await forge.ensureLabels(want);
}

/* ---------- processes ---------- */
/** Reviewers normally write something every few minutes; this much silence means one is hung. */
const REVIEW_STALL_MINUTES = 45;
/** Stop a detached claude run and the commands it started (its own process group). */
const stop = (pid: number | null, log: string) => { if (!pid || !alive(pid, log)) return; try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } };
/** Is the claude run that writes `log` still running? Its pid may belong to another program by now (proc.ts). */
const alive = (pid: number | null, log: string) => aliveAs(pid, (p) => isRun(p, log));
const readLog = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const lastWrite = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : Date.now());
const quietMinutes = (p: string) => (existsSync(p) ? (Date.now() - statSync(p).mtimeMs) / 60_000 : 0);

function claude(cwd: string, prompt: string, args: string[], tag: string, resume?: string | null): { pid: number | null; log: string } {
  // With several Claude accounts, the run signs in with the active one, and its log name says which (never the token).
  const account = CLAUDE_TOKENS.length > 1 ? nextAccount(ACCOUNTS(), CLAUDE_TOKENS.length, Date.now(), RESERVE).index : 0;
  const log = join(LOGS, `${logTag(tag, account, CLAUDE_TOKENS.length)}-${Date.now()}.log`);
  const fd = openSync(log, 'a');
  // The graph trial (agents.graphTrial) runs half the issues without the code graph, to measure what it saves.
  const graphOff = GRAPH_TRIAL && graphTrialOff(tag);
  if (graphOff) writeSync(fd, GRAPH_OFF_LINE + '\n');
  const env = { ...process.env, ...(CLAUDE_TOKENS.length ? authEnv(CLAUDE_TOKENS[account]) : {}), MC_CLAUDE_TOKENS: undefined, ...(graphOff ? { [GRAPH_ENV]: 'off' } : {}) };
  const child = spawn('claude', ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...(resume ? ['--resume', resume] : []), ...args], { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  child.on('error', (e) => writeFileSync(log, JSON.stringify({ type: 'result', subtype: 'error_spawn', is_error: true, result: String(e) }) + '\n', { flag: 'a' }));
  child.unref();
  closeSync(fd);
  return { pid: child.pid ?? null, log };
}

/**
 * The skills a Claude session has in this folder (the host's own, its plugins', the repository's and the built-in ones).
 * `/context` runs without asking a model, and the session lists its skills first. Null when that can't be read.
 */
const skillsSeen = new Map<string, { at: number; skills: string[] | null }>();
async function hostSkills(cwd: string, args: string[] = []): Promise<string[] | null> {
  const key = [cwd, ...args].join('\0'), hit = skillsSeen.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.skills;
  const out = await run$('claude', ['-p', '/context', '--output-format', 'stream-json', '--verbose', ...args], { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
    .then((x) => x.stdout, (e) => String((e as { stdout?: string }).stdout ?? ''));
  const skills = availableSkills(out);
  skillsSeen.set(key, { at: Date.now(), skills });
  return skills;
}
/** Which reviewers can't start here because the host lacks a skill the repo requires of them, in words; empty when all can. */
async function lackingSkills(cfg: AgentsConfig, kinds: ReviewKind[], cwd: string): Promise<string> {
  const out: string[] = [];
  for (const k of kinds) {
    const want = cfg.reviewers?.[k]?.skills ?? [];
    const have = want.length ? await hostSkills(cwd, cfg.reviewers?.[k]?.claudeArgs) : null;
    // Unreadable: start it anyway. Its log still has to show the skills.
    const missing = have ? missingSkills(want, have) : [];
    if (missing.length) out.push(`the ${k} reviewer needs ${missing.map((x) => '`' + x + '`').join(', ')}`);
  }
  return out.join('; ');
}

/* ---------- context for fresh agents ---------- */
async function comments(issue: number, pr: number | null): Promise<Comment[]> {
  const get = (read: Promise<{ id: number; body: string; created_at: string; html_url?: string; user?: { type?: string } }[]>, where: Comment['where']) =>
    read.then((cs) => cs.map((c) => ({ id: c.id, body: c.body ?? '', created_at: c.created_at, url: c.html_url, where, user: c.user }))).catch(() => [] as Comment[]);
  const all = [
    ...(await get(forge.issueComments(issue), 'issue')),
    ...(pr ? await get(forge.prComments(pr), 'pr') : []),
  ];
  return all.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
async function decisionsText(cfg: ReturnType<typeof loadConfig>): Promise<string> {
  return (await forge.fileText(cfg.decisionsFile).catch(() => null)) ?? '(no decisions file)';
}
/** Everything recorded about an issue, for an author or reviewer that starts with no memory. */
async function pack(s: State, cfg: ReturnType<typeof loadConfig>, issue: number, key: string, r?: Pick<Run, 'pr' | 'history'>): Promise<string> {
  const i = await forge.issue(issue);
  const parent = await forge.parent(issue).catch(() => null);
  const blockers = await forge.blockedBy(issue).catch(() => []);
  const dependencies = [];
  for (const b of blockers.filter((x) => x.state === 'closed').slice(0, 8)) {
    dependencies.push({ number: b.number, title: b.title, pr: await forge.mergedPrFor(b.number).catch(() => null) });
  }
  const cs = await comments(issue, r?.pr ?? null);
  return contextPack({
    issue: { number: i.number, title: i.title, body: i.body, labels: i.labels.map((l) => l.name), milestone: i.milestone?.title ?? null },
    comments: cs, parent: parent ? { number: parent.number, title: parent.title, body: parent.body ?? '' } : null, dependencies,
    decisions: await decisionsText(cfg), pendingDecisions: s.pendingRows,
    history: r?.history, replies: r ? cs.filter((c) => c.where === 'pr' && (isHuman(c) || c.body.startsWith('agent-reply:'))) : undefined,
  }, key);
}

/** Each run's comments as this check read them, so Slack needs no reads of its own. */
const threads = new Map<number, Comment[]>();
/** The maintainer's new comments on a run's issue and PR: queue them for the decision log and for the author. */
async function readOwnerComments(s: State, r: Run) {
  const cs = await comments(r.issue, r.pr);
  threads.set(r.issue, cs);
  const k = `run:${r.issue}`;
  const fresh = cs.filter((c) => c.id > (s.seen[k] ?? 0) && isHuman(c));
  if (cs.length) s.seen[k] = Math.max(s.seen[k] ?? 0, ...cs.map((c) => c.id));
  if (!fresh.length) return;
  const record = loadConfig().recordDecisions !== false;
  if (record) s.decisionInputs.push(...fresh.map((c) => ({ issue: r.issue, key: r.key, url: c.url, body: c.body, at: c.created_at })));
  (r.peNotes ??= []).push(...fresh.map((c) => c.body));
  const from = fresh.map(commentAuthor);
  (r.peFrom ??= []).push(...from);
  note(s, r.issue, commentedNote(from, record));
}
const peBlock = (notes: string[]) => `${Owner()} commented on ${words().name}:\n\n${notes.map((b) => `> ${b.replace(/\n/g, '\n> ')}`).join('\n\n')}\n\nThese are decisions: follow them.`;

/** An issue waiting for the maintainer gets their answer: the author carries on, and the PR is reviewed afresh with the decision in context. */
async function answerWaiting(s: State, r: Run, cfg: ReturnType<typeof loadConfig>): Promise<boolean> {
  if ((r.state !== 'needs-you' && r.state !== 'ready') || alive(r.pid, r.log) || !r.peNotes?.length) return false;
  // A reply by hand is the maintainer's go-ahead: it clears a railguard stop and gives the issue a fresh budget.
  r.halted = undefined; r.runs = 0; r.reviewRounds = {};
  if (!(await allow(s, cfg, r, 'author'))) return true;
  const msg = `${peBlock(r.peNotes)} Carry on with the issue accordingly. If you change code, run the checks and push; if ${owner()} said a finding is not to be fixed, reply on the PR with "agent-reply:" and leave the code. If you are still blocked, ask again with an "agent-question:" comment.`;
  const from = r.peFrom;
  r.peNotes = []; r.peFrom = [];
  r.nudged = false;
  const p = r.sessionId ? claude(r.dir, msg, authorArgs(cfg.claudeArgs, r), `${r.key}-answer`, r.sessionId)
    : claude(r.dir, authorPrompt({ issue: r.issue, title: r.title, pack: await pack(s, cfg, r.issue, r.key, r) }) + '\n\n' + msg, authorArgs(cfg.claudeArgs, r), `${r.key}-answer`);
  r.pid = p.pid; r.log = p.log;
  r.reviewedSha = null; // review again, even without a new commit: the reviewers now know the maintainer's decision
  reopenFailed(r.reviews); // the reviewers that failed it, not the ones that passed it
  r.round = Math.min(r.round, cfg.maxFixRounds - 1); // and allow one more fix round after it
  await setState(s, r, r.pr ? 'fixing' : 'working');
  note(s, r.issue, answeredNote(from, !!r.pr));
  return true;
}

/** A routine question left unanswered for `autoProceed.minutes` is settled by the agent's own recommendation. */
async function proceedUnanswered(s: State, r: Run, cfg: ReturnType<typeof loadConfig>) {
  const ap = cfg.autoProceed;
  if (!ap?.minutes || r.state !== 'needs-you' || alive(r.pid, r.log) || r.halted || r.peNotes?.length) return;
  const cs = await comments(r.issue, r.pr ?? null);
  const q = agentThread(cs).question;
  const labels = await forge.issue(r.issue).then((i) => i.labels.map((l) => l.name)).catch(() => null);
  if (!labels) return; // can't tell whether the issue is protected: leave it to the maintainer
  const v = autoProceed({ question: q, title: r.title, labels, now: Date.now(), minutes: ap.minutes, protect: [...(ap.protect ?? AUTO_PROCEED_PROTECT), ...(ap.protectAlso ?? [])], protectLabels: ap.protectLabels });
  if (!v.go) return;
  await comment(r.issue, `agent-proceed: ${Owner()} hasn't answered this question for ${ap.minutes} minutes and it touches no protected topic, so the agent goes ahead with its own recommendation (standing rule: agents.autoProceed). ${Owner()} can override it by replying here.`);
  (r.peNotes ??= []).push(`No answer to your agent-question after ${ap.minutes} minutes. Standing rule: go ahead with the option you recommended, and say in an "agent-log:" comment which one you took. If you made no recommendation, pick the safest reversible option.`);
  (r.peFrom ??= []).push('auto-proceed');
  threads.get(r.issue)?.push({ id: 0, body: 'agent-proceed:', created_at: new Date().toISOString(), where: 'issue' }); // so Slack can say what settled it
  note(s, r.issue, `auto-proceed: ${v.why}`);
}

/* ---------- Slack (optional, slack.ts) ---------- */
/** An issue's web address (GitLab's host is read from the checkout's remote). */
const issueUrl = (() => {
  let gl = 'gitlab.com';
  if (KIND === 'gitlab') try { gl = remoteParts(execFileSync('git', ['-C', CHECKOUT, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }))?.host ?? gl; } catch { /* no remote */ }
  return (n: number) => (KIND === 'gitlab' ? `https://${gl}/${REPO}/-/issues/${n}` : `https://github.com/${REPO}/issues/${n}`);
})();
/** What waits for a person on this run right now. */
function waitingOn(r: Run, cs: Comment[], cfg: ReturnType<typeof loadConfig>, url: string): Waiting | null {
  if (r.peNotes?.length || alive(r.pid, r.log)) return null; // answered, or the agent is on it
  if (r.state === 'needs-you') {
    const q = agentThread(cs).question;
    if (q?.id !== undefined) return { key: `q:${q.id}`, kind: 'question', title: r.title, url: cs.find((c) => c.id === q.id)?.url ?? url, text: q.body, question: { kind: null, options: [], recommended: null, ...q.question, text: q.body }, q: q.id, askedAt: Date.parse(q.at) };
    return { key: `stop:${r.since}`, kind: 'stop', title: r.title, url, text: r.note ?? 'The agent stopped.' };
  }
  const byHand = !ADD_MERGE_LABEL && !cfg.autoMerge?.enabled;
  if (r.state === 'ready' && r.pr && (byHand || r.mergePerson)) return { key: `ready:${r.pr}`, kind: 'ready', title: r.title, url, text: byHand ? '' : `Not merged automatically: ${r.mergeWhy ?? 'it needs a person'}.` };
  return null;
}
async function tellInSlack(s: State, cfg: ReturnType<typeof loadConfig>) {
  if (!SLACK.bot || !slackOn(cfg)) return;
  slackCfg = cfg.slack;
  const all = s.slack ?? [];
  const keep: Notice[] = [];
  for (const issue of new Set([...s.runs.map((r) => r.issue), ...all.map((n) => n.issue)])) {
    const mine = all.filter((n) => n.issue === issue);
    const r = s.runs.find((x) => x.issue === issue);
    const cs = threads.get(issue) ?? [];
    // Not read in this check (a pause, a failed read): leave everything as it is rather than guess that it was answered.
    if (r && !cs.length) { keep.push(...mine); continue; }
    const w = r ? waitingOn(r, cs, cfg, issueUrl(issue)) : null;
    if (!w && !mine.length) continue;
    // Something new needs its issue's owner; what is already sent only needs a look at the clock.
    const known = w && mine.some((n) => n.key === w.key && n.sent.length) && mine.length === 1;
    const i = known && r ? null : await forge.issue(issue).catch(() => null);
    if (!known && !i) { keep.push(...mine); continue; }
    const got = await notify({
      cfg: cfg.slack!, api: slackApi(SLACK.bot), repo: REPO!, issue, title: r?.title ?? i?.title ?? '', url: w?.url ?? issueUrl(issue), owners: i ? issueOwners(i) : mine[0].owners ?? [],
      notices: mine, waiting: w, now: Date.now(), log: (msg) => note(s, issue, msg),
      after: (key) => { const at = cs.findIndex((c) => `q:${c.id}` === key); return at < 0 ? [] : cs.slice(at + 1); },
    });
    keep.push(...got.map((n) => ({ ...n, owners: i ? issueOwners(i) : n.owners })));
  }
  s.slack = keep;
}
/** Answers from Slack, handled as they come. They only post a comment: the next check reads it like any other. */
function listenToSlack() {
  if (!SLACK.app || !SLACK.bot) return;
  const api = slackApi(SLACK.bot);
  const say = (issue: number | null, msg: string) => console.log(`[slack] ${issue ? `#${issue}: ` : ''}${msg}`);
  listen({
    appToken: SLACK.app, log: (m) => say(null, m),
    handle: answers({
      repo: REPO!, api, cfg: () => slackCfg, log: say,
      issue: async (n) => { const i = await forge.issue(n); return { title: i.title, url: issueUrl(n), owners: issueOwners(i), open: i.state === 'open' }; },
      openQuestion: async (n) => agentThread(await comments(n, load().runs.find((r) => r.issue === n)?.pr ?? null)).question?.id ?? null,
      comment: async (n, body) => { await forge.comment(n, body); wait = INTERVAL; },
    }),
  });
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
    if (alive(s.scribe.pid, s.scribe.log)) return;
    const limited = usageLimit(parseResult(readLog(s.scribe.log))?.text, Date.now(), lastWrite(s.scribe.log));
    if (limited) { const log = s.scribe.log; s.decisionInputs.unshift(...s.scribe.inputs); s.scribe = null; limitHit(s, limited, 'the decision scribe', log); return; }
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
  const openPR = (await forge.prsByHead(branch)).find((p) => p.state === 'OPEN')?.number ?? null;
  const open = !!openPR;
  s.decisionsPR = openPR;
  // The branch's tip now, so a recreate never overwrites rows another host pushed a moment ago.
  const tip = (await run$('git', ['-C', CHECKOUT, 'ls-remote', 'origin', `refs/heads/${branch}`])).stdout.split(/\s/)[0] ?? '';
  if (!existsSync(wt)) await run$('git', ['-C', CHECKOUT, 'worktree', 'add', '-f', '--detach', wt]);
  await run$('git', ['-C', wt, 'fetch', '-q', 'origin', BASE, ...(open ? [`+refs/heads/${branch}:refs/remotes/origin/${branch}`] : [])]);
  // -f: this worktree is the orchestrator's own, so drop anything a failed attempt left behind.
  if (open) await run$('git', ['-C', wt, 'checkout', '-q', '-f', '-B', branch, `origin/${branch}`]);
  else await run$('git', ['-C', wt, 'checkout', '-q', '-f', '-B', branch, `origin/${BASE}`]);
  const file = join(wt, cfg.decisionsFile);
  // A repo's first decision creates the file.
  if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `# Decisions\n\nDecisions recorded from ${words().name} comments by the Mission Control orchestrator.\n`); }
  // Rows still waiting in the open PR (from any host), for the context packs.
  const mainRows = new Set((await run$('git', ['-C', wt, 'show', `origin/${BASE}:${cfg.decisionsFile}`]).catch(() => ({ stdout: '' }))).stdout.split('\n'));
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
    const body = [`Decisions ${owner()} made in ${words().name} comments, captured by the Mission Control orchestrator so that every fresh agent and reviewer reads them. Each row cites its source. Edit or delete rows before merging if the wording is off.`, '', ...issues.map((n) => `Refs #${n}`), '', MC_MARK].join('\n');
    s.decisionsPR = await forge.createPr(branch, BASE, `Record decisions from ${owners()} comments`, body);
  }
  for (const n of issues) await comment(n, `Recorded as ${ids.join(', ')} in the decision log (${prRef(s.decisionsPR)}). Agents and reviewers will follow it from now on.`);
  note(s, null, `recorded ${ids.join(', ')} in ${prRef(s.decisionsPR)}`);
}

/* ---------- one check ---------- */
async function tick(s: State) {
  const cfg = loadConfig();
  threads.clear();
  const lim = { maxFixRounds: cfg.maxFixRounds, stallMinutes: cfg.stallMinutes, hungMinutes: cfg.hungMinutes ?? 60 };

  // 1. The queue, and each item's dependencies.
  // Only this host's people's issues (agents.issueScope / --issues): the rest stay queued for their own hosts.
  const scope = scopeNow(cfg, s);
  const waiting = (await forge.openIssues(QUEUE_LABEL)).filter((i) => !s.runs.some((r) => r.issue === i.number));
  const names = (i: (typeof waiting)[number]) => i.labels.map((l) => l.name);
  for (const i of waiting) {
    if (inScope(scope, i) || OWN_QUEUE || !wantedHosts(names(i), cfg).some((w) => w.toLowerCase() === HOST.toLowerCase()) || s.blockedNoted[i.number] === 'scope') continue;
    s.blockedNoted[i.number] = 'scope';
    note(s, i.number, `assigned to this host, which only works on ${describeScope(scope)}: stays queued`);
  }
  const queued = waiting.filter((i) => inScope(scope, i) && mayStart(cfg, names(i)));
  // Issues meant for a machine that has been offline too long (agents.assignFallbackMinutes).
  const lapsed = new Set<number>();
  const elsewhere = cfg.assignFallbackMinutes ? waiting.filter((i) => inScope(scope, i) && !mayStart(cfg, names(i))) : [];
  if (elsewhere.length) {
    const seen = (await forge.openIssues(STATUS_LABEL)).map((i) => decodeStatus(i.body)).filter((x): x is OrchestratorStatus => !!x);
    const hosts = poolHosts(mergeStatuses(seen), cfg);
    for (const i of elsewhere) {
      const wanted = wantedHosts(names(i), cfg);
      if (hosts.some((h) => h.online && isWanted(wanted, h))) continue;
      const req = [...await forge.issueComments(i.number)].reverse().find((c) => c.body.startsWith('agent-request:'));
      if (!assignmentLapsed({ wanted, hosts, minutes: cfg.assignFallbackMinutes, requestedAt: req?.created_at })) continue;
      lapsed.add(i.number); queued.push(i);
    }
  }
  const queue: { issue: number; key: string; title: string; requestedAt: string; waitingOn: number[]; rank: number; note?: string }[] = [];
  for (const i of queued) {
    const blockers = await forge.blockedBy(i.number).catch(() => []);
    const subs = i.openSubIssues;
    const waitingOn = blockers.filter((b) => b.state === 'open').map((b) => b.number);
    const comments = await forge.issueComments(i.number);
    const req = [...comments].reverse().find((c) => c.body.startsWith('agent-request:'));
    const noteText = req ? requestNote(req.body) : undefined;
    if (subs > 0) {
      await labels(i.number, [], [QUEUE_LABEL]);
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
    // Check the host's budget without charging it: the start below can still lose the claim to another host or find
    // no worktree slot, and a run that never started must not count towards maxRunsPerHour.
    if (!(await allow(s, cfg, null, 'other', 1, null, false))) break;
    // Another host may have started it since this check read the queue.
    if (!(await allow(s, cfg, null, 'other'))) break;
    const now = await forge.issue(n).catch(() => null);
    if (!now || now.state !== 'open' || !now.labels.some((l) => l.name === QUEUE_LABEL)) { note(s, n, 'skipped: no longer queued (another orchestrator host may have taken it)'); continue; }
    if (!inScope(scope, now)) { note(s, n, 'skipped: handed to someone else (mc:owner:)'); continue; }
    if (!lapsed.has(n) && !mayStart(cfg, now.labels.map((l) => l.name))) { note(s, n, 'skipped: assigned to another machine (mc:host:)'); continue; }
    try {
      // MC_PROJECT: the GitLab start script names the project instead of letting glab guess among the checkout's remotes.
      const out = await run$('bash', ['-lc', cfg.start.replace(/\{n\}/g, String(n))], { cwd: CHECKOUT, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, MC_PROJECT: REPO! } });
      const where = parseStartOutput(out.stdout + out.stderr);
      if (!where) throw new Error(`couldn't read the worktree from the start command's output:\n${(out.stdout + out.stderr).slice(-600)}`);
      const own = issueRunSettings(now.labels.map((l) => l.name));
      const a = claude(where.dir, authorPrompt({ issue: n, title: q.title, note: q.note, pack: await pack(s, cfg, n, q.key) }), authorArgs(cfg.claudeArgs, own), `${q.key}-author`);
      s.launches = chargeLaunches(s.launches ?? [], 1);
      s.runs.push({ issue: n, key: q.key, title: q.title, name: where.name, branch: where.branch, dir: where.dir, state: 'working', round: 0, since: new Date().toISOString(),
        sessionId: null, log: a.log, pid: a.pid, pr: null, reviewedSha: null, reviews: {}, runs: 1, ...own });
      delete s.blockedNoted[n];
      // Comments before the start are already in the context pack; only later ones are new decisions.
      s.seen[`run:${n}`] = Math.max(0, ...(await comments(n, null)).map((c) => c.id));
      await labels(n, ['agent-state:working'], startRemoves(now.labels.map((l) => l.name), QUEUE_LABEL));
      if (lapsed.has(n)) note(s, n, `its machine (${wantedHosts(now.labels.map((l) => l.name), cfg).join(' or ')}) has been offline for over ${cfg.assignFallbackMinutes} minutes, so ${HOST} took it`);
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
      await labels(n, ['agent-state:needs-you'], [QUEUE_LABEL, 'agent-state:blocked']);
      await comment(n, `The orchestrator couldn't start an agent on #${n}:\n\n\`\`\`\n${msg.slice(-1500)}\n\`\`\``);
      note(s, n, 'start failed');
    }
  }

  // 2b. Agent slots that would sit idle with nothing ready in the queue: queue the best ready issues (agents.autoDispatch).
  const readyLeft = queue.filter((q) => !q.waitingOn.length && !s.runs.some((r) => r.issue === q.issue)).length;
  const idle = untrusted || paused || s.holdStarts ? 0 : freeSlots({ maxParallel: cfg.maxParallel, busy: s.runs.filter((r) => BUSY.includes(r.state)).length, runs: s.runs.length, maxWorktrees: cfg.maxWorktrees ?? 9 }) - readyLeft;
  if (!OWN_QUEUE && cfg.autoDispatch?.enabled && idle > 0) try { await autoDispatch(s, cfg, idle); } catch (e) { note(s, null, `auto-dispatch check failed: ${(e as Error).message.split('\n')[0]}`); }

  // 3-4. Watch every run and act on what changed. Failing PRs are fixed one at a time (the repair queue).
  // While Claude's plan limit is in force, wait: anything started now would only hit it again.
  if (!paused) try { await repairQueue(s, cfg); } catch (e) { repairAllow = new Set(); note(s, null, `repair queue check failed: ${(e as Error).message.split('\n')[0]}`); }
  if ((!OWN_QUEUE || s.mainFix) && !paused && !untrusted && cfg.autopilot?.mainFix !== false) try { await mainFixer(s, cfg); } catch (e) { note(s, null, `main fixer check failed: ${(e as Error).message.split('\n')[0]}`); }
  for (const r of paused ? [] : [...s.runs]) {
    try { await watch(s, r, cfg, lim); } catch (e) { note(s, r.issue, `check failed: ${(e as Error).message.split('\n')[0]}`); }
  }

  try { await tellInSlack(s, cfg); } catch (e) { note(s, null, `Slack check failed: ${(e as Error).message.split('\n')[0]}`); }

  // Every other open PR that is only behind the base branch gets it merged in, so the maintainer never has to press "Update branch".
  if (!OWN_QUEUE && !paused) try { await syncBehind(s); } catch (e) { note(s, null, `branch sync check failed: ${(e as Error).message.split('\n')[0]}`); }

  // Every other open PR gets the same three reviewers.
  if (!OWN_QUEUE && !paused && !untrusted && reviewsEveryPr(cfg)) try { await reviewOutside(s, cfg); } catch (e) { note(s, null, `reviews of other PRs failed: ${(e as Error).message.split('\n')[0]}`); }

  // The maintainer's comments become decisions on one rolling PR.
  if (cfg.recordDecisions === false) { s.decisionInputs = []; s.unrecorded = null; }
  else if (!paused) try { await scribe(s, cfg); } catch (e) { note(s, null, `decision log failed: ${(e as Error).message.split('\n')[0]}`); }

  // 5. Heartbeat.
  await heartbeat(s, cfg, queue);
}

/**
 * Queue up to `want` ready issues for agents when this host has idle slots and nothing ready in its queue (agents.autoDispatch):
 * the same issues the repo's next.sh offers (unclaimed, unassigned, no open blockers or sub-issues), minus excluded labels.
 * They start on the next check through the usual queue, so claims, blockers and slots work as for issues sent by hand.
 */
let lastDispatchScan = 0;
async function autoDispatch(s: State, cfg: ReturnType<typeof loadConfig>, want: number) {
  // Reading every open issue and its blockers costs calls, so look every five minutes at most.
  if (Date.now() - lastDispatchScan < 5 * 60_000) return;
  lastDispatchScan = Date.now();
  const ad = cfg.autoDispatch!;
  // Only this host's people's issues: another person's backlog is theirs to dispatch.
  const scope = scopeNow(cfg);
  const open = (await forge.allOpenIssues()).filter((i) => inScope(scope, i) && mayStart(cfg, i.labels.map((l) => l.name)));
  const ranked = dispatchCandidates(open.map((i) => ({
    number: i.number, labels: i.labels.map((l) => l.name), assignees: i.assignees.length, isPr: false, openSubIssues: i.openSubIssues,
    milestone: i.milestone?.number ?? null, milestoneTitle: i.milestone?.title ?? null,
  })), { exclude: ad.excludeLabels, milestones: ad.milestones });
  let queued = 0;
  for (const n of ranked) {
    if (queued >= want) break;
    const blockers = await forge.blockedBy(n).catch(() => null);
    if (!blockers || blockers.some((b) => b.state === 'open')) continue;
    // Anyone can open an issue on a public repository. A stranger's is built only when someone with access picked it.
    const i = open.find((x) => x.number === n)!;
    if (nextRank(i.labels.map((l) => l.name)) === Infinity && !(await forge.trusted(i.user?.login, i.association).catch(() => false))) continue;
    await labels(n, [QUEUE_LABEL], []);
    await comment(n, `agent-request: auto-dispatch (queued ${new Date().toISOString()}). ${HOST} had an idle agent slot and nothing ready in its queue, so the orchestrator queued the best ready issue (agents.autoDispatch). Remove \`${QUEUE_LABEL}\` or add \`${PAUSED_LABEL}\` to keep it for later.`).catch(() => undefined);
    note(s, n, 'auto-dispatched: an agent slot was idle, so this ready issue was queued');
    queued++;
  }
  if (!queued && ranked.length) note(s, null, `auto-dispatch: ${want} slot${want > 1 ? 's' : ''} idle, but no candidate issue is free of open blockers`);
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
  const open = (await forge.openPrs()).slice(0, 50).filter((p) => !p.draft && !owned.includes(p.number));
  const prs = [];
  for (const p of open) prs.push(await forge.pr(p.number));
  const cands = [];
  for (const p of prs) {
    if (p.mergeStateStatus !== 'BEHIND') continue;
    cands.push({ number: p.number, draft: false, behind: true, ci: prCi(await prChecks(p.headRefOid).catch(() => [])) });
  }
  for (const n of behindPrs(cands, owned, !mainState.failing.length && !mainState.pending, 3)) {
    const sha = prs.find((p) => p.number === n)!.headRefOid;
    try {
      await forge.updateBranch(n, sha);
      note(s, null, `${prRef(n)} was only behind the base branch: merged it in; CI runs again`);
    } catch (e) {
      note(s, null, `couldn't update ${prRef(n)} with the base branch: ${(e as Error).message.split('\n')[0]}`);
    }
  }
}

/* ---------- reviews of PRs no run here wrote (outside.ts) ---------- */
/** On by default where the host has commit statuses to share the result with (GitHub). */
const reviewsEveryPr = (cfg: ReturnType<typeof loadConfig>) => cfg.reviewEveryPr !== false && !!forge.statuses;
let statusWarned = '';
/** Write the reviews' result on a commit. False when GitHub refused it (the token needs "Commit statuses: write"), noted once per reason. */
async function postStatus(s: State, sha: string, state: ReviewState, reviews: OutsideReview['reviews'], text = statusText(state, HOST, reviews)): Promise<boolean> {
  try {
    await forge.statuses!.write(sha, REVIEWS_CONTEXT, state, text);
    statusWarned = '';
    return true;
  } catch (e) {
    // Without the command: it names the commit, so the same refusal would be noted again for every commit.
    const why = (e as Error).message.split('\n')[0].replace(/^Command failed: gh api .*?: gh: /, '');
    if (why !== statusWarned) { statusWarned = why; note(s, null, `couldn't write the ${REVIEWS_CONTEXT} status (the GitHub token needs "Commit statuses: write"): ${why}`); }
    return false;
  }
}
const statusesOf = async (sha: string) => readStatuses(await forge.statuses!.read(sha), Date.now());
const outsideRunning = (x: OutsideReview) => REVIEW_KINDS.some((k) => x.reviews[k]?.verdict === 'running');

/**
 * Whether `sha` is nothing but a merge of the base branch into `parent`, as "Update branch" makes: the tree must be
 * exactly what git makes of the two parents, so a merge with an edit or a hand-resolved conflict in it is reviewed.
 */
async function baseMergeOf(sha: string, base: string): Promise<string | null> {
  const git = (...a: string[]) => run$('git', ['-C', CHECKOUT, ...a], { maxBuffer: 8 * 1024 * 1024 }).then((x) => x.stdout.trim());
  try {
    const parents = (await git('rev-list', '--parents', '-n', '1', sha)).split(' ').slice(1);
    if (parents.length !== 2) return null;
    await git('merge-base', '--is-ancestor', parents[1], `origin/${base}`);
    const merged = await git('merge-tree', '--write-tree', parents[0], parents[1]);
    return merged === await git('rev-parse', `${sha}^{tree}`) ? parents[0] : null;
  } catch { return null; } // a conflict, an unknown commit or an older git: review it
}

/** Watch the outside reviews that run, and start one more when there is room. */
let lastOutsideScan = 0;
async function reviewOutside(s: State, cfg: ReturnType<typeof loadConfig>) {
  const list = (s.outside ??= []);
  for (const x of list.filter(outsideRunning)) {
    try { await watchOutside(s, x, cfg); } catch (e) { note(s, x.pr, `review check failed: ${(e as Error).message.split('\n')[0]}`); }
    if (pausedNow(s)) return;
  }
  if (cfg.maxParallel === 0 || (s.outsideOffUntil ?? 0) > Date.now()) return; // a host set to start nothing, or signed out of Claude
  // Listing the PRs costs calls, so look every five minutes at most.
  if (Date.now() - lastOutsideScan < 5 * 60_000) return;
  lastOutsideScan = Date.now();
  const open = await forge.openPrs();
  s.headsSeen = headsSeen(s.headsSeen ?? {}, open.map((p) => ({ number: p.number, sha: p.sha })), Date.now());

  // The main fixer's PR counts as outside: its run has no reviewers of its own.
  const owned = s.runs.map((r) => r.pr ?? 0);
  const ownedBranches = s.runs.map((r) => r.branch);
  for (const x of [...list]) {
    const p = open.find((q) => q.number === x.pr);
    const gone = !p || owned.includes(x.pr) || ownedBranches.includes(p.branch);
    // The head moved on, so a verdict on the old one is no use: the new head is reviewed once it stands still.
    if (outsideRunning(x) && (gone || p.sha !== x.sha)) { note(s, x.pr, `stopped its reviewers: ${gone ? 'the PR is closed or an agent here owns it' : 'a new commit was pushed'}`); await stopOutside(x); }
    if (gone) list.splice(list.indexOf(x), 1);
  }

  const slots = Math.min(REVIEW_SLOTS.length, cfg.reviewParallel ?? 2);
  const cands = outsideCandidates({
    prs: open,
    owned, ownedBranches, seen: s.headsSeen, now: Date.now(), hold: HOLD_LABEL, queue: MERGE_LABEL,
  });
  for (const c of cands) {
    // Read s.outside again each time: startOutside replaces it, and a stale copy would never see the slots fill up.
    const x = s.outside.find((y) => y.pr === c.number);
    if (x && outsideRunning(x)) continue;
    const again = c.labels.includes(REREVIEW_LABEL);
    // A result never changes on its own, so it is read from GitHub once per commit.
    const head = s.headsSeen[c.number];
    if (head.done && !again) continue;
    const st = await statusesOf(c.sha);
    head.done = !!st.result;
    if (st.heldBy && st.heldBy !== HOST) continue;
    if (st.result && !(again && st.result === 'failure')) continue;
    const p = open.find((q) => q.number === c.number)!;
    await run$('git', ['-C', CHECKOUT, 'fetch', '-q', 'origin', p.base, c.sha]).catch(() => undefined);
    // Only the base branch merged into a commit that passed: the pass carries over. That needs no room.
    if (!st.result) {
      let from: string | null = c.sha, passed = false;
      for (let i = 0; i < 5 && !passed && (from = await baseMergeOf(from!, p.base)); i++) passed = (await statusesOf(from)).result === 'success';
      if (passed && await postStatus(s, c.sha, 'success', {})) { note(s, c.number, `${c.sha.slice(0, 7)} only merges ${p.base} into a reviewed commit: its reviews carry over`); continue; }
    }
    if (s.outside.filter(outsideRunning).length >= slots) continue;
    // A red or conflicting head will change anyway: review the one that fixes it.
    if (prCi(await prChecks(c.sha).catch(() => []))?.ok === false) continue;
    if ((await forge.pr(c.number)).mergeable === 'CONFLICTING') continue;
    try { if (!(await startOutside(s, cfg, x, p, again))) break; } catch (e) {
      head.at = Date.now(); // try again after the settle time, not on every check
      note(s, c.number, `couldn't start its reviewers: ${(e as Error).message.split('\n')[0]}`);
    }
  }
}

/** The last "this host lacks a skill" note, so it is written once. */
let skillsNoted = '';
/** False: no room in this hour's budget, so nothing else starts on this check either. */
async function startOutside(s: State, cfg: ReturnType<typeof loadConfig>, was: OutsideReview | undefined, p: OpenPull, again: boolean): Promise<boolean> {
  const sha = p.sha, named = namedIssue(p.body);
  const linked = named ? await forge.issue(named).catch(() => null) : null;
  if (linked?.labels.some((l) => l.name === PAUSED_LABEL)) return true;
  const base = `origin/${p.base}`;
  const changed = (range: string) => run$('git', ['-C', CHECKOUT, 'diff', '--name-only', range], { maxBuffer: 32 * 1024 * 1024 }).then((o) => o.stdout.split('\n').filter(Boolean)).catch(() => null);
  const reviews = { ...(was?.reviews ?? {}) };
  if (again) for (const k of REVIEW_KINDS) if (reviews[k]?.verdict === 'fail') delete reviews[k];
  const uiPass = reviews.ui?.verdict === 'pass' ? reviews.ui.sha : undefined;
  const plan = cfg.fewerReviews === false ? { run: [...REVIEW_KINDS], kept: {} as Partial<Record<ReviewKind, string>> }
    : reviewsToRun({ uiPaths: cfg.uiPaths, sha, reviews, prFiles: await changed(`${base}...${sha}`), sinceUiPass: uiPass && uiPass !== sha ? await changed(`${uiPass}..${sha}`) : null });
  const now = Date.now();
  s.launches = (s.launches ?? []).filter((t) => t > now - 3_600_000);
  if (!outsideRoom(s.launches.length, plan.run.length, cfg.budget?.maxRunsPerHour ?? DEFAULT_BUDGET.maxRunsPerHour)) return false;

  const lacking = await lackingSkills(cfg, plan.run, CHECKOUT);
  if (lacking) {
    // Another host may have them, so the PR isn't taken.
    if (skillsNoted !== lacking) { skillsNoted = lacking; note(s, p.number, `not reviewed by this host: ${lacking}, which it doesn't have (docs/AGENTS.md, "Required skills")`); }
    return true;
  }
  skillsNoted = '';

  const x: OutsideReview = {
    pr: p.number, issue: linked && !linked.isPr ? named! : p.number, title: p.title, key: `PR-${p.number}`, sha, dir: null,
    reviews, round: (was?.round ?? 0) + (plan.run.length ? 1 : 0), history: was?.history ?? [],
  };
  for (const k of REVIEW_KINDS) if (plan.kept[k] && !reviews[k]) reviews[k] = { pid: null, log: '', verdict: 'pass', findings: [], sha, kept: plan.kept[k] };
  // Take the commit, then read it back: when two hosts did, the first one has it.
  if (!(await postStatus(s, sha, 'pending', reviews))) return false;
  x.claimedAt = now;
  if ((await statusesOf(sha)).heldBy !== HOST) return true;
  if (again) await labels(p.number, [], [REREVIEW_LABEL]);
  s.outside = [...(s.outside ?? []).filter((y) => y.pr !== p.number), x];
  if (!plan.run.length) { await postStatus(s, sha, reviewState(reviews, sha, sha), reviews); return true; }
  await launchOutside(s, cfg, x, plan.run, base);
  note(s, p.number, `${plan.run.length} fresh reviewer${plan.run.length === 1 ? '' : 's'} (${plan.run.join(', ')}) started on ${sha.slice(0, 7)}: a PR no agent here wrote`);
  return true;
}

/** Start reviewers in a worktree at exactly the commit under review, with its own ports for the UI reviewer's app. */
async function launchOutside(s: State, cfg: ReturnType<typeof loadConfig>, x: OutsideReview, kinds: ReviewKind[], base: string) {
  if (!x.dir) {
    const dir = join(HOME, 'review-worktrees', `pr-${x.pr}`);
    await removeWorktree(dir, true);
    await run$('git', ['-C', CHECKOUT, 'worktree', 'prune']).catch(() => undefined);
    await run$('git', ['-C', CHECKOUT, 'worktree', 'add', '-q', '--detach', dir, x.sha]);
    x.dir = dir;
    const used = (s.outside ?? []).filter((y) => y !== x && y.dir).map((y) => Number(readLog(join(y.dir!, '.worktree.env')).match(/^WORKTREE_SLOT=(\d+)$/m)?.[1]));
    writeFileSync(join(dir, '.worktree.env'), reviewEnv(REVIEW_SLOTS.find((n) => !used.includes(n)) ?? REVIEW_SLOTS[0], x.pr, cfg.reviewPorts));
    if (existsSync(join(CHECKOUT, '.env'))) copyFileSync(join(CHECKOUT, '.env'), join(dir, '.env'));
  }
  const scratch = join(HOME, 'review', x.key, x.sha.slice(0, 7));
  mkdirSync(scratch, { recursive: true });
  const ctx = await pack(s, cfg, x.issue, x.title.match(/\b[A-Z]{2,5}-\d+\b/)?.[0] ?? x.key, { pr: x.issue === x.pr ? null : x.pr, history: x.history });
  for (const k of kinds) {
    const rc = { ...DEFAULT_REVIEWERS[k], ...cfg.reviewers?.[k] };
    const prompt = reviewerPrompt(k, { repo: REPO!, issue: x.issue, title: x.title, pr: x.pr, sha: x.sha, base, sources: rc.sources, scratch, instructions: rc.instructions, skills: rc.skills, pack: ctx, outside: true });
    const args = withModel(withEffort(['--allowedTools', ...REVIEWER_TOOLS[k], ...skillTools(rc.skills ?? [], rc.skills?.length ? await hostSkills(x.dir, rc.claudeArgs) : null), ...words().reviewTools, '--disallowedTools', ...REVIEWER_DENY, ...words().reviewDeny, ...(rc.claudeArgs ?? [])], cfg.effort), cfg.model);
    const p = claude(x.dir, prompt, args, `${x.key}-review-${k}`);
    x.reviews[k] = { pid: p.pid, log: p.log, verdict: 'running', sha: x.sha };
  }
  s.launches = chargeLaunches(s.launches ?? [], kinds.length);
}

async function stopOutside(x: OutsideReview) {
  for (const k of REVIEW_KINDS) if (x.reviews[k]?.verdict === 'running') { stop(x.reviews[k]!.pid, x.reviews[k]!.log); delete x.reviews[k]; }
  if (x.dir) { await removeWorktree(x.dir, true); x.dir = null; }
}

async function watchOutside(s: State, x: OutsideReview, cfg: ReturnType<typeof loadConfig>) {
  const retry: ReviewKind[] = [];
  for (const k of REVIEW_KINDS) {
    const rv = x.reviews[k]; if (!rv || rv.verdict !== 'running') continue;
    const hung = alive(rv.pid, rv.log) && quietMinutes(rv.log) >= REVIEW_STALL_MINUTES;
    if (hung) stop(rv.pid, rv.log);
    else if (alive(rv.pid, rv.log)) continue;
    const done = hung ? null : parseResult(readLog(rv.log));
    const limited = usageLimit(done?.text, Date.now(), lastWrite(rv.log));
    if (limited) {
      // The limit isn't a verdict: drop this round's open reviews. The commit is picked up again after the reset.
      limitHit(s, limited, `${prRef(x.pr)}'s reviewers`, rv.log);
      await stopOutside(x);
      return;
    }
    if (done && !done.ok && signedOut(done.text)) {
      await stopOutside(x);
      s.outsideOffUntil = Date.now() + SIGNED_OUT_MS;
      await postStatus(s, x.sha, 'pending', {}, RELEASED);
      note(s, x.pr, `Claude's sign-in on ${HOST} failed, so its reviews go to another host. Sign in with \`claude auth login\`; this host tries again in an hour`);
      return;
    }
    const said = done ? parseVerdict(done.text) : null;
    // A pass without a skill the team requires is no pass.
    const skipped = said?.verdict === 'pass' ? unusedSkills(cfg.reviewers?.[k]?.skills ?? [], readLog(rv.log)) : [];
    const v = skipped.length ? null : said;
    if (!v && !(x.retried ?? []).includes(k)) { (x.retried ??= []).push(k); retry.push(k); continue; }
    const got = v ?? { verdict: 'fail' as const, findings: [{ title: skipped.length ? 'Required skill not used' : 'No verdict', detail: `The reviewer ended twice ${skipped.length ? `without running ${skipped.join(', ')}` : 'without a verdict'}. Add the \`${REREVIEW_LABEL}\` label to review this commit again.` }] };
    // Comment first: if GitHub refuses it, the verdict is read again on the next check.
    await forge.prComment(x.pr, reviewComment(k, x.sha, got, x.round));
    rv.verdict = got.verdict; rv.findings = got.findings;
    x.history.push({ round: x.round, kind: k, verdict: got.verdict, findings: got.findings });
    note(s, x.pr, `${k} review: ${got.verdict}${got.findings.length ? ` (${got.findings.length} blocking)` : ''}`);
  }
  if (retry.length) {
    note(s, x.pr, `${retry.join(', ')} review ended without a verdict that counts: started again once`);
    await launchOutside(s, cfg, x, retry, `origin/${(await forge.pr(x.pr)).base}`);
  }
  if (outsideRunning(x)) {
    if (Date.now() - (x.claimedAt ?? 0) > CLAIM_REFRESH_MS && await postStatus(s, x.sha, 'pending', x.reviews)) x.claimedAt = Date.now();
    return;
  }
  await finishOutside(s, x);
}
async function finishOutside(s: State, x: OutsideReview) {
  await postStatus(s, x.sha, reviewState(x.reviews, x.sha, x.sha), x.reviews);
  if (x.dir) { await removeWorktree(x.dir, true); x.dir = null; }
}

async function observe(r: Run, cfg: AgentsConfig): Promise<Observation> {
  const log = readLog(r.log);
  r.sessionId ??= parseSessionId(log);
  const authorAlive = alive(r.pid, r.log);
  const issue = await forge.issue(r.issue);
  const prs = await forge.prsByHead(r.branch);
  let p: ForgePull | undefined = runPr(prs, r.since);
  // No PR on the agent's branch: the agent may be working on a PR opened from another branch that closes this issue.
  // (The search API has a tight limit, so only once the author has stopped or the run already knows its PR.)
  if ((!p || p.state === 'CLOSED') && (!authorAlive || r.pr)) {
    const found = r.pr ? [await forge.pr(r.pr).catch(() => null)].filter((x) => !!x) as Awaited<ReturnType<typeof forge.pr>>[]
      : await forge.prsMentioning(r.issue).catch(() => []);
    const hit = closingPr(r.issue, found);
    if (hit) p = await forge.pr(hit.number);
  }
  // The list endpoint has no mergeability: read the open PR itself.
  if (p && p.state === 'OPEN') p = await forge.pr(p.number);
  let ci: Observation['ci'] = null;
  if (p && p.state === 'OPEN') ci = prCi(await prChecks(p.headRefOid).catch(() => []));
  // A head that may be our own merge of the base branch: read its parents so step() can tell.
  let headParents: string[] | undefined;
  if (p && p.state === 'OPEN' && r.syncFrom && p.headRefOid !== r.reviewedSha) {
    headParents = await forge.commitParents(p.headRefOid).catch(() => undefined);
  }
  const reviewers: Observation['reviewers'] = {};
  let limitedUntil: number | null = null;
  const limitedReviews: ReviewKind[] = [];
  let limitedLog: string | null = null;
  for (const k of REVIEW_KINDS) {
    const rv = r.reviews[k]; if (!rv || rv.verdict !== 'running') continue;
    // A reviewer that has written nothing for this long is hung: stop it, and step() starts fresh ones on the head once.
    if (alive(rv.pid, rv.log) && quietMinutes(rv.log) >= REVIEW_STALL_MINUTES) {
      stop(rv.pid, rv.log);
      reviewers[k] = { alive: false, result: null, stalled: true };
      continue;
    }
    const done = alive(rv.pid, rv.log) ? null : parseResult(readLog(rv.log));
    const limited = usageLimit(done?.text, Date.now(), lastWrite(rv.log));
    if (limited) { limitedUntil = Math.max(limitedUntil ?? 0, limited); limitedReviews.push(k); limitedLog ??= rv.log; continue; }
    reviewers[k] = { alive: alive(rv.pid, rv.log), result: done ? parseVerdict(done.text) ?? { verdict: 'fail', findings: [{ title: 'No verdict', detail: `The reviewer finished without a JSON verdict. Its last words: ${done.text.slice(-300)}` }] } : null };
    // A pass without a skill the team requires is no pass. A fail stands: its findings are real, and the fix is reviewed again.
    const skipped = reviewers[k]!.result?.verdict === 'pass' ? unusedSkills(cfg.reviewers?.[k]?.skills ?? [], readLog(rv.log)) : [];
    if (skipped.length) reviewers[k] = { alive: false, result: null, skipped };
  }
  // Starting again stops the others too, so wait for them first.
  if (REVIEW_KINDS.some((k) => reviewers[k]?.alive)) for (const k of REVIEW_KINDS) if (reviewers[k]?.skipped) reviewers[k] = { alive: true, result: null };
  // A head this host added to the merge queue that the queue took out again without merging it.
  let ejected: Observation['ejected'] = null;
  if (p && p.state === 'OPEN' && r.state === 'ready' && r.queuedSha && r.queuedSha === p.headRefOid) {
    const events = await forge.queue?.events(p.number).catch(() => []) ?? [];
    if (ejectedFromQueue(events, (r.queuedAt ?? 0) - 60_000)) {
      // GitHub also takes a PR out of the queue as it merges it: only an open PR, read again now, was ejected.
      const again = await forge.pr(p.number).catch(() => null);
      if (again && again.state === 'OPEN') ejected = await queueFailure(p.number);
    }
  }
  return {
    ejected,
    authorAlive, authorResult: authorAlive ? null : parseResult(log), authorResultAt: authorAlive ? null : lastWrite(r.log), question: authorAlive || p ? null : openQuestion(await comments(r.issue, null)), quietMinutes: quietMinutes(r.log), issueClosed: issue.state === 'closed',
    pr: p ? { number: p.number, state: p.state === 'OPEN' ? 'open' : p.state === 'MERGED' ? 'merged' : 'closed', headSha: p.headRefOid } : null, ci, reviewers,
    conflict: p?.state === 'OPEN' && p.mergeable === 'CONFLICTING',
    behind: p?.state === 'OPEN' && p.mergeStateStatus === 'BEHIND', headParents, mainPassing: mainState.passing,
    limitedUntil, limitedReviews, limitedLog,
    released: !authorAlive && !p && !(issue.assignees ?? []).length && !issue.labels.some((l) => l.name === 'status:in-progress'),
    paused: issue.labels.some((l) => l.name === PAUSED_LABEL),
  };
}

/** The checks that failed in a PR's latest merge-queue run, and the error lines of the first failed job's log. */
async function queueFailure(pr: number): Promise<{ checks: string[]; detail: string }> {
  const q = forge.queue!;
  const runs = await q.runs().catch(() => []);
  let jobs: QueueJob[] = [];
  for (const run of queueRuns(runs, pr).slice(0, 5)) {
    jobs = failedQueueJobs(await q.jobs(run.id).catch(() => []));
    if (jobs.length) break;
  }
  const checks = [...new Set(jobs.map((j) => j.name))];
  const first = jobs.find((j) => !/ci-ok/.test(j.name)) ?? jobs[0];
  let detail = '';
  if (first) {
    const log = await q.jobLog(first.id).catch(() => '');
    detail = log.split('\n').map((l) => l.replace(/^\S+Z /, '')).filter((l) => /FAILED|ERROR|Error|error:|##\[error\]|Multiple head/.test(l)).slice(-25).join('\n').slice(-3000);
  }
  return { checks, detail };
}

async function watch(s: State, r: Run, cfg: ReturnType<typeof loadConfig>, lim: { maxFixRounds: number; stallMinutes: number }) {
  const o = await observe(r, cfg);
  try { await watchRun(s, r, o, cfg, lim); } finally { if (reviewsEveryPr(cfg)) await postRunStatus(s, r, o); }
}
/** The `mission-control/reviews` status on the head of a run's PR: written when it changes, and again while it is pending so no other host takes the PR. */
async function postRunStatus(s: State, r: Run, o: Observation) {
  if (o.pr?.state !== 'open') return;
  const state = reviewState(r.reviews, r.reviewedSha, o.pr.headSha);
  const now = `${o.pr.headSha}:${state}`;
  if (r.reviewStatus === now && (state !== 'pending' || Date.now() - (r.reviewStatusAt ?? 0) < CLAIM_REFRESH_MS)) return;
  if (await postStatus(s, o.pr.headSha, state, r.reviews)) { r.reviewStatus = now; r.reviewStatusAt = Date.now(); }
}
async function watchRun(s: State, r: Run, o: Observation, cfg: ReturnType<typeof loadConfig>, lim: { maxFixRounds: number; stallMinutes: number }) {
  if (o.pr) r.pr = o.pr.number;
  // The agent works on this PR again: nothing is pushed to a labelled PR, so take the label off.
  if (r.mergeLabelSha && r.state !== 'ready' && o.pr?.state === 'open') {
    await labels(o.pr.number, [], [MERGE_LABEL]);
    r.mergeLabelSha = undefined;
    note(s, r.issue, `took ${MERGE_LABEL} off ${prRef(o.pr.number)}: its agent is working on it again`);
  }
  await readOwnerComments(s, r);
  await proceedUnanswered(s, r, cfg);
  if (await answerWaiting(s, r, cfg)) return;
  if (r.halted) return; // stopped by the railguard: wait for the maintainer's reply
  reserveGuard(s, r, o);
  if (await afterLimit(s, r, o, cfg)) return;
  for (const a of step(r, o, lim)) await act(s, r, a, o, cfg);
  if (r.state === 'ready' && o.pr?.state === 'open') {
    if (ADD_MERGE_LABEL) await addMergeLabel(s, r, o);
    else if (cfg.autoMerge?.enabled) await autoMerge(s, r, o, cfg);
  }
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
    note(s, r.issue, 'resumed the agent after the usage limit');
    return true;
  }
  const authorLimited = !o.authorAlive ? usageLimit(o.authorResult?.text, Date.now(), o.authorResultAt ?? Date.now()) : null;
  if (o.limitedReviews?.length) {
    for (const k of o.limitedReviews) delete r.reviews[k];
    // A round the usage limit cut off is not a review of the commit: don't count it toward the loop railguard.
    r.reviewRounds = refundReview(r.reviewRounds, r.reviewedSha);
    r.reviewedSha = null;
    await labels(r.issue, [], o.limitedReviews.map((k) => `review:${k}:running`));
  }
  if (authorLimited) r.limitResume = true;
  const until = Math.max(authorLimited ?? 0, o.limitedUntil ?? 0);
  if (!until) return false;
  limitHit(s, until, `#${r.issue}${authorLimited ? "'s agent" : "'s reviewers"}`, authorLimited ? r.log : o.limitedLog);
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
    const closed = await forge.issue(n).then((i) => i.state === 'closed').catch(() => false);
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
    case 'stop-author': {
      // Ask once, then force it if the same process is still there on a later pass.
      if (r.hungStopped === r.pid) { try { if (r.pid) process.kill(-r.pid, 'SIGKILL'); } catch { try { if (r.pid) process.kill(r.pid, 'SIGKILL'); } catch { /* gone */ } } return; }
      stop(r.pid, r.log); r.hungStopped = r.pid;
      await comment(r.issue, `<!-- mc --> **Stopped a hung agent.** ${a.note}`);
      note(s, r.issue, `stopped the hung author session (pid ${r.pid ?? '?'})`);
      return;
    }
    case 'sync': {
      // GitHub merges the base branch into the PR branch (never a rebase), so the reviewed commits stay as they are.
      r.syncFrom = a.sha;
      try {
        await forge.updateBranch(o.pr!.number, a.sha);
        note(s, r.issue, `${prRef(o.pr!.number)} was behind the base branch: merged it in; CI runs again, reviews carry over`);
      } catch (e) {
        delete r.syncFrom; // try again next pass instead of waiting for a head that will never come
        note(s, r.issue, `couldn't update ${prRef(o.pr!.number)} with the base branch: ${(e as Error).message.split('\n')[0]}`);
      }
      return;
    }
    case 'rerun': {
      // One re-run of the failed jobs on this head (they pass on the default branch), before the agent is woken.
      (r.rerunShas ??= []).push(a.sha); r.rerunShas = r.rerunShas.slice(-20);
      r.rerun = { sha: a.sha, checks: a.checks };
      await forge.rerunFailed(a.sha).catch((e) => note(s, r.issue, `couldn't re-run the failed jobs: ${(e as Error).message.split('\n')[0]}`));
      note(s, r.issue, `CI failed on ${a.checks.join(', ')}, which pass on ${mainState.branch}: re-ran the failed jobs once before waking the agent`);
      return;
    }
    case 'flake': {
      r.rerun = undefined;
      const got = recordFlakes({ flakes: s.flakes ?? [], checks: a.checks, pr: o.pr!.number, now: Date.now(), reported: s.flakyReported ?? {} });
      s.flakes = got.flakes;
      note(s, r.issue, `${a.checks.join(', ')} passed on the re-run: a flaky check`);
      if (!OWN_QUEUE && cfg.autopilot?.flaky !== false) for (const check of got.stabilize) await openFlakyIssue(s, check);
      return;
    }
    case 'carry': {
      r.reviewedSha = a.sha; r.syncedSha = a.sha;
      note(s, r.issue, `${a.sha.slice(0, 7)} only merges the base branch into the reviewed head: reviews carry over`);
      return;
    }
    case 'finish': {
      if (r.repairing) await releaseRepair(s, r, `${prRef(r.pr ?? '?')} is merged`);
      await labels(r.issue, [], [`agent-state:${r.state}`]);
      s.runs = s.runs.filter((x) => x !== r);
      if (a.note) await comment(r.issue, `**Done.** ${a.note}`);
      // Free the worktree too, or the start command still counts it against its nine slots.
      note(s, r.issue, await removeWorktree(r.dir, !a.note));
      note(s, r.issue, a.log ? `done: ${a.log}, slot freed` : a.note ? 'done: released without a PR, slot freed' : `done: ${prRef(r.pr ?? '?')} merged, slot freed`);
      return;
    }
    case 'review': {
      if (a.restart) {
        // One reviewer hung, or skipped a required skill: only the reviewers without a verdict on this head start again.
        for (const k of REVIEW_KINDS) if (r.reviews[k]?.verdict === 'running') { stop(r.reviews[k]!.pid, r.reviews[k]!.log); delete r.reviews[k]; }
        (r.reviewRestarts ??= []).push(a.sha);
        const skipped = REVIEW_KINDS.filter((k) => o.reviewers[k]?.skipped);
        note(s, r.issue, skipped.length ? `${skipped.map((k) => `the ${k} reviewer passed without running ${o.reviewers[k]!.skipped!.join(', ')}`).join('; ')}: starting again on ${a.sha.slice(0, 7)}`
          : `a reviewer wrote nothing for ${REVIEW_STALL_MINUTES} minutes, so it was stopped; starting it again on ${a.sha.slice(0, 7)}`);
      }
      // Bring the worktree to the PR head the reviewers should see.
      await run$('git', ['-C', r.dir, 'fetch', '-q', 'origin', r.branch]).catch(() => undefined);
      await run$('git', ['-C', r.dir, 'merge', '-q', '--ff-only', 'FETCH_HEAD']).catch(() => undefined);
      const base = (await forge.pr(o.pr!.number).then((x) => x.base).catch(() => BASE)) || BASE;
      // Which reviewers this commit needs (reviewsToRun): a file list that can't be read means "run it".
      const changed = (range: string) => run$('git', ['-C', r.dir, 'diff', '--name-only', range], { maxBuffer: 32 * 1024 * 1024 }).then((x) => x.stdout.split('\n').filter(Boolean)).catch(() => null);
      const uiPass = r.reviews.ui?.verdict === 'pass' ? r.reviews.ui.sha : undefined;
      const plan = cfg.fewerReviews === false
        ? { run: [...REVIEW_KINDS], kept: {} as Partial<Record<ReviewKind, string>> }
        : reviewsToRun({ uiPaths: cfg.uiPaths, sha: a.sha, reviews: r.reviews, prFiles: await changed(`origin/${base}...${a.sha}`), sinceUiPass: uiPass && uiPass !== a.sha ? await changed(`${uiPass}..${a.sha}`) : null });
      const lacking = await lackingSkills(cfg, plan.run, r.dir);
      if (lacking) {
        // Asked again on every check, so it goes on by itself once they are installed.
        const why = `${HOST} can't review ${prRef(o.pr!.number)}: ${lacking}, which this host doesn't have. Install it there for the account that runs the orchestrator, and the review starts on the next check (docs/AGENTS.md, "Required skills").`;
        if (r.state !== 'needs-you' || r.note !== why) await setState(s, r, 'needs-you', why);
        return;
      }
      if (plan.run.length && !(await allow(s, cfg, r, 'review', plan.run.length, a.sha))) return;
      for (const k of REVIEW_KINDS) {
        const why = plan.kept[k]; if (!why) continue;
        const had = r.reviews[k];
        if (had?.verdict === 'pass' || had?.verdict === 'fail') had.kept = why;
        else {
          r.reviews[k] = { pid: null, log: '', verdict: 'pass', findings: [], sha: a.sha, kept: why };
          await labels(r.issue, [`review:${k}:pass`], [`review:${k}:running`, `review:${k}:fail`]);
        }
        note(s, r.issue, `${k} review not run again: ${why}`);
      }
      r.reviewedSha = a.sha;
      if (!plan.run.length) return;
      const scratch = join(HOME, 'review', r.key, a.sha.slice(0, 7));
      mkdirSync(scratch, { recursive: true });
      const ctx = await pack(s, cfg, r.issue, r.key, r);
      for (const k of plan.run) {
        const rc = { ...DEFAULT_REVIEWERS[k], ...cfg.reviewers?.[k] };
        const prompt = reviewerPrompt(k, { repo: REPO!, issue: r.issue, title: r.title, pr: o.pr!.number, sha: a.sha, base: `origin/${base}`, sources: rc.sources, scratch, instructions: rc.instructions, skills: rc.skills, pack: ctx });
        const args = withModel(withEffort(['--allowedTools', ...REVIEWER_TOOLS[k], ...skillTools(rc.skills ?? [], rc.skills?.length ? await hostSkills(r.dir, rc.claudeArgs) : null), ...words().reviewTools, '--disallowedTools', ...REVIEWER_DENY, ...words().reviewDeny, ...(rc.claudeArgs ?? [])], r.effort ?? cfg.effort), r.model ?? cfg.model);
        const p = claude(r.dir, prompt, args, `${r.key}-review-${k}`);
        r.reviews[k] = { pid: p.pid, log: p.log, verdict: 'running', sha: a.sha };
      }
      await labels(r.issue, plan.run.map((k) => `review:${k}:running`), plan.run.flatMap((k) => [`review:${k}:pass`, `review:${k}:fail`]));
      await setState(s, r, 'reviewing');
      note(s, r.issue, `${plan.run.length} fresh reviewer${plan.run.length === 1 ? '' : 's'} (${plan.run.join(', ')}) started on ${a.sha.slice(0, 7)} (${prRef(o.pr!.number)})`);
      return;
    }
    case 'record-reviews': {
      for (const k of REVIEW_KINDS) {
        const v = a.results[k]; const rv = r.reviews[k];
        if (!v || !rv || rv.verdict === v.verdict) continue;
        rv.verdict = v.verdict; rv.findings = v.findings;
        (r.history ??= []).push({ round: r.round + 1, kind: k as ReviewKind, verdict: v.verdict, findings: v.findings });
        await labels(r.issue, [`review:${k}:${v.verdict}`], [`review:${k}:running`]);
        await forge.prComment(o.pr!.number, reviewComment(k as ReviewKind, r.reviewedSha ?? '', v, r.round + 1));
        note(s, r.issue, `${k} review: ${v.verdict}${v.findings.length ? ` (${v.findings.length} blocking)` : ''}`);
      }
      return;
    }
    case 'resume': {
      // A fix for a failing PR waits its turn: one agent at a time, across hosts, until the PR being fixed is merged.
      if (a.repair && !repairAllow.has(r.issue) && !(await priorityRepair(s, r))) {
        if (r.state !== 'repair-queued') await setState(s, r, 'repair-queued');
        r.note = s.repairWhy || 'Waiting for the repair queue.';
        return;
      }
      if (a.eject) {
        r.ejectedSha = a.eject; r.queuedSha = undefined;
        await comment(r.issue, `**The merge queue took ${prRef(r.pr ?? '?')} out without merging it.** Its agent is looking at the failed queue run now; the PR goes back to the queue once it is green again.`).catch(() => undefined);
      }
      if (a.nextRound) r.round += 1;
      if (a.nudge) r.nudged = true;
      if (r.peNotes?.length) { a = { ...a, prompt: `${peBlock(r.peNotes)}\n\n${a.prompt}` }; r.peNotes = []; r.peFrom = []; }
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
  const labelsNow = await forge.issue(r.issue).then((i) => i.labels.map((l) => l.name)).catch(() => [] as string[]);
  if (!fastLane(labelsNow, mainState.failing)) return false;
  if (!r.fastLaned) { r.fastLaned = true; note(s, r.issue, 'a next:N priority: its PR is fixed now, without waiting for the repair queue'); }
  return true;
}

/** The issue whose agent may fix its PR in this check (null: none of this host's). Set by repairQueue each check. */
let repairAllow = new Set<number>();
/** The default branch's head and its checks, as read by this check's repair queue. */
let mainState: { branch: string; sha: string; failing: string[]; passing: string[]; pending: boolean } = { branch: 'main', sha: '', failing: [], passing: [], pending: true };

/**
 * Decide whose failing PR is fixed now. The lock is the mc:repairing label on one issue, so every host shares one
 * queue. It is held until that PR is merged (or the issue needs the maintainer), and nothing is fixed while the base branch is red.
 */
async function repairQueue(s: State, cfg: ReturnType<typeof loadConfig>) {
  repairAllow = new Set();
  const lanes = Math.max(1, cfg.repairLanes ?? 1);
  const mine = s.runs.map((r) => r.issue);
  // A holder whose agent has gone quiet gives the lock up, so the PRs behind it aren't waiting on nobody.
  for (const r of s.runs) if (r.repairing && r.state === 'stalled' && givesUpLock(r.state)) await releaseRepair(s, r, 'its agent has gone quiet');
  const holders = async () => (await forge.openIssues(REPAIR_LABEL)).map((i) => i.number);
  let held = await holders();
  const branch = await forge.defaultBranch();
  const branchSha = await forge.branchSha(branch);
  const all = { check_runs: branchSha ? await forge.checkRuns(branchSha).catch(() => []) : [] };
  // Only the checks the branch's rules require decide whether it is red: a deploy that runs on every push, and
  // fails for reasons outside the code, must not hold every PR or start the main fixer.
  const required = await forge.requiredChecks(branch);
  const checks = { check_runs: requiredRuns(all.check_runs, required) };
  const mainSha = await forge.branchSha(branch);
  // A red required check on the default branch's head gets one re-run of its failed jobs before the branch counts as red:
  // a flaky run would otherwise hold every merge and every repair. While the
  // re-run runs, the branch is pending, not red; if it fails again, the branch is red and the main fixer takes over.
  let failingNow = failingChecks(checks.check_runs);
  if (failingNow.length && branchSha && cfg.autopilot?.mainRerun !== false && s.mainRerunSha !== branchSha) {
    s.mainRerunSha = branchSha;
    const rerun = await forge.rerunFailed(branchSha).catch((e) => { note(s, null, `couldn't re-run ${branch}'s failed jobs: ${(e as Error).message.split('\n')[0]}`); return []; });
    if (rerun.length) { note(s, null, `${branch} failed ${failingNow.join(', ')} at ${branchSha.slice(0, 7)}: re-ran the failed jobs once before treating it as red`); failingNow = []; }
  }
  const mainFailing = failingNow.map((c) => `${branch}: ${c}`);
  mainState = {
    branch, sha: mainSha, failing: failingNow,
    passing: [...new Set(all.check_runs.filter((c) => c.status === 'completed' && (c.conclusion === 'success' || c.conclusion === 'skipped' || c.conclusion === 'neutral')).map((c) => c.name))],
    pending: checksPending(all.check_runs, required) || (!failingNow.length && failingChecks(checks.check_runs).length > 0),
  };
  const waiting = s.runs.filter((r) => r.state === 'repair-queued' && r.pr);
  // A lane held too long while its PR is only in review or waiting goes back, so the others aren't held up (agents.repairMaxMinutes).
  for (const r of s.runs) {
    if (r.repairing && holdExpired({ since: r.repairingSince, state: r.state, maxMinutes: cfg.repairMaxMinutes, others: waiting.length, now: Date.now() })) {
      await releaseRepair(s, r, `held its lane over ${cfg.repairMaxMinutes} minutes without a fix running`);
      held = await holders();
    }
  }
  let ranked = waiting.map((r) => r.issue);
  const files: Record<number, string[]> = {};
  if (!mainFailing.length && waiting.length && (lanes > 1 || (!held.length && waiting.length > 1))) {
    const open = (await forge.openPrs()).slice(0, 30);
    const openPrs: { number: number; body: string; files: string[] }[] = [];
    for (const p of open) openPrs.push({ number: p.number, body: p.body, files: await forge.prFiles(p.number).catch(() => []) });
    // Each issue's PR files: this host's runs know their PR; other hosts' lanes are found by the PR that names the issue.
    const prOf = (issue: number) => s.runs.find((r) => r.issue === issue)?.pr
      ?? openPrs.find((p) => new RegExp(`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of)\\s+#${issue}\\b`, 'i').test(p.body))?.number;
    for (const i of [...held, ...waiting.map((r) => r.issue)]) { const pr = prOf(i); files[i] = openPrs.find((p) => p.number === pr)?.files ?? []; }
    if (waiting.length > 1) {
      const cands = [];
      for (const r of waiting) {
        const blocking = await forge.blocking(r.issue).catch(() => []);
        cands.push({ issue: r.issue, pr: r.pr!, files: files[r.issue] ?? [], blocks: blocking.filter((b) => b.state === 'open').length,
          rank: await forge.issue(r.issue).then((i) => nextRank(i.labels.map((l) => l.name))).catch(() => Infinity) });
      }
      ranked = rankRepairs(cands, openPrs);
    }
  }
  let turn = repairTurns({ holders: held, mine, ranked, mainFailing, lanes, files });
  if (turn.take.length) {
    for (const i of turn.take) await labels(i, [REPAIR_LABEL], []);
    held = await holders();
    turn = repairTurns({ holders: held, mine, ranked: ranked.filter((i) => !turn.take.includes(i)), mainFailing, lanes, files });
  }
  // A lane this host took in a race it lost goes back (beyond the lane count, the lowest issue numbers win).
  const kept = [...held].sort((a, b) => a - b).slice(0, lanes);
  for (const r of s.runs) {
    if (held.includes(r.issue) && !kept.includes(r.issue)) { await labels(r.issue, [], [REPAIR_LABEL]); r.repairing = false; r.repairingSince = undefined; }
    if (turn.allow.includes(r.issue) && !r.repairing) {
      r.repairing = true; r.repairingSince = Date.now();
      note(s, r.issue, lanes > 1 ? 'its turn in the repair queue: the agent fixes this PR alongside the other lanes' : 'its turn in the repair queue: the agent fixes this PR while the others wait');
    }
  }
  repairAllow = new Set(turn.allow);
  if (turn.why !== (s.repairWhy ?? '')) { s.repairWhy = turn.why; if (turn.why && waiting.length) note(s, null, `repair queue: ${turn.why}`); }
}
async function releaseRepair(s: State, r: Run, why: string) {
  await labels(r.issue, [], [REPAIR_LABEL]);
  r.repairing = false;
  r.repairingSince = undefined;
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
  const open = await forge.openIssues(FLAKY_LABEL).catch(() => []);
  (s.flakyReported ??= {})[check] = Date.now();
  if (open.some((i) => i.title.includes(`\`${check}\``))) return;
  const key = await newKey('ENG');
  const title = `${key ? key + ': ' : ''}Stabilize the flaky CI check \`${check}\``;
  const made = await forge.createIssue(title, flakyIssueBody(check, s.flakes ?? [], REPO!), [FLAKY_LABEL, QUEUE_LABEL]);
  note(s, made, `opened to stabilize the flaky check ${check}, queued for an agent`);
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
    await comment(s.lastMerge.issue, `**${m.branch} went red right after the orchestrator merged ${prRef(s.lastMerge.pr)}** (${m.failing.join(', ')}). Auto-merge waits until ${m.branch} is green, and the main fixer takes over if it stays red.`).catch(() => undefined);
  }
  const f = s.mainFix ?? null;
  const locks = await forge.openIssues(MAIN_FIX_LABEL);
  let fixPr: Parameters<typeof mainFixStep>[0]['fixPr'] = null;
  if (f?.pr) {
    const p = await forge.pr(f.pr);
    let ci: { ok: boolean; failing: string[] } | null = null;
    if (p.state === 'OPEN') {
      const runs = { check_runs: await forge.checkRuns(p.headRefOid) };
      ci = !runs.check_runs.length || runs.check_runs.some((c) => c.status !== 'completed') ? null : { ok: !failingChecks(runs.check_runs).length, failing: failingChecks(runs.check_runs) };
    }
    fixPr = { number: p.number, state: p.state === 'MERGED' ? 'merged' : p.state === 'OPEN' ? 'open' : 'closed', ci };
  } else if (f && !alive(f.pid, f.log)) {
    // The fixer may have opened its PR: find it by branch.
    const prs = await forge.prsByHead(f.branch).catch(() => []);
    if (prs[0]) { f.pr = prs[0].number; return; }
  }
  const a = mainFixStep({
    failing: m.failing, mainSha: m.sha, redSince: s.mainRedSince ?? null, now: Date.now(), graceMinutes: cfg.autopilot?.mainGraceMinutes ?? 10,
    fix: f, fixAlive: alive(f?.pid ?? null, f?.log ?? ''), fixPr, otherHostFixing: locks.some((i) => i.number !== f?.issue), maxRounds: cfg.maxFixRounds,
  });
  const why = a.do === 'none' ? a.why ?? '' : a.do;
  if (why !== s.mainFixWhy) { s.mainFixWhy = why; if (why && m.failing.length) note(s, f?.issue ?? null, `main fixer: ${why}`); }
  if (a.do === 'clear') {
    if (f?.issue) { await comment(f.issue, `${m.branch} is green again. Closing.`).catch(() => undefined); await forge.closeIssue(f.issue).catch(() => undefined); }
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
    note(s, f.issue, `main fixer: ${prRef(f.pr)} fails ${a.failing.join(', ')}; sent back to the fixer (round ${f.rounds})`);
  } else if (a.do === 'start') {
    if (!(await allow(s, cfg, null, 'other'))) return;
    const sha7 = m.sha.slice(0, 7);
    const issue = { number: await forge.createIssue(`${m.branch} is red: ${a.checks.join(', ')}`, `${MC_MARK}\nThe checks ${a.checks.map((c) => '`' + c + '`').join(', ')} fail on \`${m.branch}\` at ${m.sha}, so every open ${words().pr} inherits the failure and the repair queue holds. The orchestrator on ${HOST} started a fixer agent; its ${words().pr} will close this issue. ${Owner()} merges it.`, [MAIN_FIX_LABEL]) };
    // Two hosts may open one at once: the lowest number keeps the lock.
    const again = (await forge.openIssues(MAIN_FIX_LABEL)).map((i) => i.number);
    if (losesMainFixLock(issue.number, again)) { await forge.closeIssue(issue.number, true).catch(() => undefined); return; }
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

/** --merge-label: put mc:merge on a ready PR once per commit, when every safeguard holds. The queue behind that label merges it. */
async function addMergeLabel(s: State, r: Run, o: Observation) {
  const pr = o.pr!;
  if (r.mergeLabelSha === pr.headSha) return;
  const p = await forge.pr(pr.number);
  if (p.labels.includes(MERGE_LABEL)) { r.mergeLabelSha = p.headRefOid; return; } // already queued by hand: if it is taken off again, it stays off
  const issue = await forge.issue(r.issue);
  const files = await forge.prFiles(pr.number);
  const verdict = mergeLabelCheck({
    state: r.state, reviews: r.reviews, reviewedSha: r.reviewedSha, headSha: p.headRefOid, headBranch: p.headRef, ci: o.ci, behind: !!o.behind, conflict: !!o.conflict,
    labels: [...p.labels, ...issue.labels.map((l) => l.name)], files, peNotes: r.peNotes?.length ?? 0,
    openQuestion: !!openQuestion(await comments(r.issue, pr.number)),
    main: { failing: mainState.failing, pending: mainState.pending },
  });
  r.mergePerson = verdict.person;
  if (!verdict.merge) {
    if (r.mergeWhy !== verdict.why) { r.mergeWhy = verdict.why; note(s, r.issue, `not adding ${MERGE_LABEL} to ${prRef(pr.number)}: ${verdict.why}`); }
    return;
  }
  try {
    await labels(pr.number, [MERGE_LABEL], []);
    r.mergeLabelSha = p.headRefOid; r.mergeWhy = undefined;
    note(s, r.issue, `added ${MERGE_LABEL} to ${prRef(pr.number)}: all three reviews passed on ${p.headRefOid.slice(0, 7)} and CI is green`);
  } catch (e) {
    note(s, r.issue, `couldn't add ${MERGE_LABEL} to ${prRef(pr.number)}: ${(e as Error).message.split('\n')[0]}`);
  }
}

/** Merge a ready PR on its own when every safeguard holds (agents.autoMerge; app code only). */
async function autoMerge(s: State, r: Run, o: Observation, cfg: ReturnType<typeof loadConfig>) {
  const pr = o.pr!;
  const p = await forge.pr(pr.number);
  const queue = !!cfg.autoMerge?.queue && !!forge.queue;
  const issue = await forge.issue(r.issue);
  const files = await forge.prFiles(pr.number);
  const verdict = mergeCheck({
    enabled: true, state: r.state, reviewedSha: r.reviewedSha, headSha: p.headRefOid, headBranch: p.headRef, ci: o.ci, behind: !!o.behind, conflict: !!o.conflict,
    labels: [...p.labels, ...issue.labels.map((l) => l.name)], files, protect: autoMergeProtect(cfg.autoMerge), peNotes: r.peNotes?.length ?? 0,
    openQuestion: !!openQuestion(await comments(r.issue, pr.number)),
    main: { failing: mainState.failing, pending: mainState.pending }, queue,
  });
  r.mergePerson = verdict.person;
  if (!verdict.merge) {
    if (r.mergeWhy !== verdict.why) { r.mergeWhy = verdict.why; note(s, r.issue, `not merging ${prRef(pr.number)} on its own: ${verdict.why}`); }
    return;
  }
  if (queue) {
    // The queue merges it once its group passes; a new head commit drops it from the queue and it is added again.
    if (r.queuedSha === p.headRefOid) return;
    try {
      await forge.queue!.add(pr.number, p.headRefOid);
      r.queuedSha = p.headRefOid; r.queuedAt = Date.now();
      await comment(r.issue, `**Added ${prRef(pr.number)} to the merge queue.** All three reviewers passed this commit, every check was green, and it changes no path ${owner()} merges. The queue tests it on top of ${mainState.branch} with the PRs queued alongside it, then merges it. Add \`${HOLD_LABEL}\` to a PR to keep it for yourself.`).catch(() => undefined);
      note(s, r.issue, `added ${prRef(pr.number)} to the merge queue (every safeguard held)`);
    } catch (e) {
      note(s, r.issue, `couldn't add ${prRef(pr.number)} to the merge queue: ${(e as Error).message.split('\n')[0]}`);
    }
    return;
  }
  try {
    const res = { sha: await forge.merge(pr.number, p.headRefOid) };
    s.lastMerge = { pr: pr.number, issue: r.issue, sha: res.sha, at: Date.now() };
    // The default branch changed: wait for its checks before the next merge.
    mainState = { ...mainState, sha: res.sha, pending: true };
    await comment(r.issue, `**Merged ${prRef(pr.number)}.** All three reviewers passed this commit, every check was green, it was up to date with ${mainState.branch}, and it changes no path ${owner()} merges. Add \`${HOLD_LABEL}\` to a PR to keep it for yourself.`).catch(() => undefined);
    note(s, r.issue, `merged ${prRef(pr.number)} (every safeguard held)`);
  } catch (e) {
    note(s, r.issue, `couldn't merge ${prRef(pr.number)}: ${(e as Error).message.split('\n')[0]}`);
  }
}

/** The last 64 KB of a file: enough for a run's result line without reading a long log every check. */
function tail(p: string): string {
  const fd = openSync(p, 'r');
  try {
    const size = statSync(p).size, n = Math.min(size, 65_536), buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}
/** Read the runs that finished since the last check into usage.json, and summarize them for the heartbeat. */
function usage(): UsageSummary | undefined {
  try {
    const read = existsSync(USAGE_FILE) ? JSON.parse(readFileSync(USAGE_FILE, 'utf8')) as { v?: number; seen: string[]; runs: RunUsage[] } : null;
    const u = read?.v === USAGE_VERSION ? read : { v: USAGE_VERSION, seen: [], runs: [] };
    const seen = new Set(u.seen);
    const files = readdirSync(LOGS).filter((f) => f.endsWith('.log')).map((name) => {
      const p = join(LOGS, name);
      return { name, mtimeMs: statSync(p).mtimeMs, tail: () => tail(p), read: () => readFileSync(p, 'utf8') };
    });
    const fresh = collect(files, seen);
    const before = u.seen.length;
    const runs = prune([...u.runs, ...fresh], seen);
    if (fresh.length || seen.size !== before || read?.v !== USAGE_VERSION) writeFileSync(USAGE_FILE, JSON.stringify({ v: USAGE_VERSION, seen: [...seen], runs }));
    return runs.length ? summarize(runs) : undefined;
  } catch (e) {
    console.error(`usage: ${(e as Error).message}`);
    return undefined;
  }
}

async function heartbeat(s: State, cfg: ReturnType<typeof loadConfig>, queue: { issue: number; key: string; waitingOn: number[] }[]) {
  const spend = usage();
  const scope = scopeNow(cfg);
  const tags = hostSettings(HOST, cfg.hosts).tags;
  const status: OrchestratorStatus = {
    host: HOST, at: new Date().toISOString(), intervalSeconds: wait, maxParallel: cfg.maxParallel,
    agents: s.runs.map((r) => ({ issue: r.issue, key: r.key, name: r.name, state: r.state, round: r.round, pr: r.pr, since: r.since, note: r.note })),
    queue: queue.map((q) => ({ issue: q.issue, key: q.key, waitingOn: q.waitingOn })),
    log: s.log.slice(0, 25),
    ...(s.statusIssue ? { issue: s.statusIssue } : {}), restartable: SUPERVISED, ...(s.holdStarts ? { startsOnHold: true } : {}),
    ...(spend ? { usage: spend } : {}),
    ...(scope.all ? {} : { scope: describeScope(scope), scopeLogins: scope.logins }),
    assigns: true, ...(tags?.length ? { tags } : {}), ...(OWN_QUEUE ? { ownQueue: QUEUE } : {}),
  };
  const fingerprint = JSON.stringify({ ...status, at: '', intervalSeconds: 0 });
  changed = fingerprint !== s.lastStatus;
  // Write when something changed, and at least every two intervals so Mission Control sees we're alive.
  if (fingerprint === s.lastStatus && Date.now() - s.lastStatusAt < 2 * wait * 1000 - 5000) return;
  const human = [
    'This issue is the heartbeat of the Mission Control orchestrator. Leave it open; the orchestrator rewrites it every few minutes.',
    '',
    `**Host:** ${status.host} · **Last check:** ${status.at} · **Agents:** ${status.agents.length}/${status.maxParallel} · **Queued:** ${status.queue.length}${status.scope ? ` · **Works on:** ${status.scope}` : ''}${s.holdStarts ? ' · **Starts on hold** (comment `resume` to start queued issues again)' : ''}`,
    '',
    '| Issue | Agent | State | Round | PR |', '|---|---|---|---|---|',
    ...status.agents.map((a) => `| #${a.issue} ${a.key} | ${a.name} | ${AGENT_STATES[a.state].label} | ${a.round} | ${a.pr ? prRef(a.pr) : ''} |`),
  ].join('\n');
  const body = encodeStatus(status, human);
  if (!s.statusIssue) {
    // Each host keeps its own heartbeat issue: the open mc:orchestrator issue whose status names this host.
    const found = await forge.openIssues(STATUS_LABEL);
    s.statusIssue = ownStatusIssue(found.map((i) => ({ number: i.number, host: decodeStatus(i.body)?.host ?? null })), HOST);
  }
  if (s.statusIssue) await forge.setIssueBody(s.statusIssue, body);
  else s.statusIssue = await forge.createIssue(`Mission Control orchestrator (heartbeat) · ${HOST}`, body, [STATUS_LABEL]);
  s.lastStatus = fingerprint; s.lastStatusAt = Date.now();
}

/* ---------- one orchestrator per repo and host ---------- */
// A service restart (systemd KillMode=process) or a second terminal can leave an older orchestrator running on the
// same state file. Two of them start duplicate runs and overwrite each other's state, so the newest one wins:
// it stops the older one on start, and an orchestrator that finds another's pid in the file exits.
const PID_FILE = join(HOME, 'orchestrator.pid');
const ownerPid = () => { try { return Number(readFileSync(PID_FILE, 'utf8').trim()) || null; } catch { return null; } };
/** Is a running orchestrator still behind this pid? */
const orchestrating = (pid: number) => aliveAs(pid, isOrchestrator);
async function takeOver() {
  mkdirSync(HOME, { recursive: true });
  const old = ownerPid();
  if (old && old !== process.pid && orchestrating(old)) {
    if (ONCE) { console.error(`An orchestrator (pid ${old}) is already running on this state; --once would race it.`); process.exit(1); }
    console.warn(`Stopping the older orchestrator (pid ${old}) on this state.`);
    try { process.kill(old, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 20 && orchestrating(old); i++) await new Promise((r) => setTimeout(r, 500));
    if (orchestrating(old)) try { process.kill(old, 'SIGKILL'); } catch { /* already gone */ }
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
  const started: { pid: number | null; log: string }[] = [...s.runs.flatMap((r) => [r, ...Object.values(r.reviews)]), ...(s.scribe ? [s.scribe] : []), ...(s.outside ?? []).flatMap((x) => Object.values(x.reviews))];
  const running = started.filter((p) => alive(p.pid, p.log));
  for (let left = seconds; left > 0; left -= INTERVAL) {
    await new Promise((r) => setTimeout(r, Math.min(left, INTERVAL) * 1000));
    if (running.some((p) => !alive(p.pid, p.log))) { wait = INTERVAL; return; }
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
    const cs = await forge.issueComments(s.statusIssue);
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
  if (SUPERVISED && startedSha && PIN !== undefined) {
    // loadConfig fetched the base branch in this check. An unreadable pin keeps the version that runs.
    const pin = pinnedCommit((await run$('git', ['-C', CHECKOUT, 'show', `origin/${BASE}:${PIN}`]).catch(() => ({ stdout: '' }))).stdout);
    if (pin && pin !== startedSha && s.restartedFor !== pin) { s.restartedFor = pin; return `${PIN} now names ${pin.slice(0, 7)}`; }
    return null;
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
  await forge.auth().catch(() => { console.error(`Sign in to ${words().name} first: ${words().cli} auth login`); process.exit(1); });
  await run$('claude', ['--version']).catch(() => { console.error('Claude Code is not on PATH. Install it first.'); process.exit(1); });
  await ensureLabels();
  const cfg = loadConfig();
  ME = (await forge.me().catch(() => '')).trim() || null;
  const scope = scopeNow(cfg);
  if (!scope.all && !scope.logins.length) console.warn(`\n⚠ This host works only on your own issues, but it couldn't read your ${words().name} login. Until it can, no agents start. Pass --issues <login> to name it.\n`);
  console.log(`Mission Control orchestrator for ${REPO} (${words().name}) in ${CHECKOUT} on host ${HOST}${ME ? ` as ${ME}` : ''}, taking issues labelled ${QUEUE_LABEL} (${describeScope(scope)}): up to ${cfg.maxParallel} agents, ${cfg.fewerReviews === false ? 'all three reviewers on every commit' : 'only the reviewers a commit needs'}, effort ${cfg.effort}, model ${cfg.model ?? 'default'}. Checking every ${INTERVAL}s, slowing to ${MAX_INTERVAL}s while nothing changes. State and logs: ${HOME}`);
  await takeOver();
  startedSha = (await run$('git', ['-C', SELF, 'rev-parse', 'HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
  slackCfg = cfg.slack;
  if (slackOn(cfg)) {
    if (!SLACK.bot) console.warn('\n⚠ agents.slack is set, but this host has no SLACK_BOT_TOKEN, so it tells nobody in Slack (docs/SLACK.md).\n');
    else if (!SLACK.app) console.warn('\n⚠ This host has no SLACK_APP_TOKEN: it sends to Slack, but another host must listen for the answers (docs/SLACK.md).\n');
    else if (!ONCE) listenToSlack();
  }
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
