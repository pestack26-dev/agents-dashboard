/**
 * The orchestrator's autopilot: what it fixes on its own, beyond the agents' own PRs.
 *
 * 1. Main fixer. When the default branch's checks fail for longer than a grace period, one host starts a fixer agent
 *    on a fresh branch. Its PR names the "main is red" issue, which is the lock the hosts share.
 * 2. Slow or flaky checks. A PR whose only failure is a check that passes on the default branch has its failed jobs
 *    re-run once before its agent is woken. When a re-run goes green, that check flaked; two PRs flaking on the same
 *    check within a day opens one issue to stabilize it, queued for an agent.
 *
 * Everything here is pure, so the decisions are tested without GitHub.
 */
import { owner, owners } from '../shared/agents';
import { forge, prRef } from '../shared/forge';

export const MAIN_FIX_LABEL = 'mc:main-fix';
export const FLAKY_LABEL = 'mc:flaky';

/* ---------- 1. the main fixer ---------- */

export interface MainFix {
  /** The "main is red" issue this host opened: the lock across hosts. */
  issue: number | null;
  /** The default branch's head when the fixer started, and its failing checks. */
  sha: string;
  checks: string[];
  branch: string;
  dir: string;
  pid: number | null;
  log: string;
  sessionId: string | null;
  pr: number | null;
  /** Fix rounds after the first PR push. */
  rounds: number;
  since: string;
  /** Told the maintainer that it is stuck: wait for them (or a green main) instead of retrying. */
  stuck?: string;
}

export type MainFixAction =
  | { do: 'none'; why?: string }
  | { do: 'start'; checks: string[] }
  | { do: 'resume'; failing: string[] }
  | { do: 'clear'; why: string }
  | { do: 'stuck'; why: string };

export interface MainFixObservation {
  /** Failing checks on the default branch's head (completed runs only). */
  failing: string[];
  mainSha: string;
  /** When this host first saw the default branch red (ms), null while green. */
  redSince: number | null;
  now: number;
  graceMinutes: number;
  fix: MainFix | null;
  fixAlive: boolean;
  fixPr: { number: number; state: 'open' | 'closed' | 'merged'; ci: { ok: boolean; failing: string[] } | null } | null;
  /** Another host holds an open "main is red" issue. */
  otherHostFixing: boolean;
  maxRounds: number;
}

/** Decide what the main fixer does on this check. */
export function mainFixStep(o: MainFixObservation): MainFixAction {
  const f = o.fix;
  if (!o.failing.length) return f ? { do: 'clear', why: 'the default branch is green again' } : { do: 'none' };
  if (!f) {
    if (o.otherHostFixing) return { do: 'none', why: 'another host is fixing the default branch' };
    if (o.redSince === null || o.now - o.redSince < o.graceMinutes * 60_000) return { do: 'none', why: 'waiting to see if the default branch stays red' };
    return { do: 'start', checks: o.failing };
  }
  if (f.stuck) return { do: 'none', why: f.stuck };
  if (o.fixAlive) return { do: 'none', why: 'the fixer is working' };
  if (!f.pr || !o.fixPr) return { do: 'stuck', why: 'The fixer stopped without opening a pull request.' };
  if (o.fixPr.state === 'merged') {
    // The fix merged but a newer head is red: start over on that head.
    return o.mainSha !== f.sha ? { do: 'clear', why: `${prRef(f.pr)} is merged but the default branch is still red` } : { do: 'none', why: `${prRef(f.pr)} is merged; waiting for the default branch's checks` };
  }
  if (o.fixPr.state === 'closed') return { do: 'stuck', why: `${prRef(f.pr)} was closed without merging.` };
  if (o.fixPr.ci === null) return { do: 'none', why: `${prRef(f.pr)}'s checks are running` };
  if (o.fixPr.ci.ok) return { do: 'none', why: `${prRef(f.pr)} is green and ready to merge` };
  if (f.rounds >= o.maxRounds) return { do: 'stuck', why: `${prRef(f.pr)} still fails (${o.fixPr.ci.failing.join(', ')}) after ${f.rounds} fix rounds.` };
  return { do: 'resume', failing: o.fixPr.ci.failing };
}

/**
 * Whether this host gives up the main-fix lock it just opened: only when another host's open lock issue has a lower
 * number. The list read right after the create can miss the new issue (GitHub's issue list lags a write), so an
 * empty list, or one without our own issue, keeps the lock. On 2026-11-30 that lag closed five lock issues in a row
 * and no fixer ever started.
 */
export function losesMainFixLock(own: number, open: number[]): boolean {
  return open.some((n) => n < own);
}

export function mainFixPrompt(o: { repo: string; base: string; sha: string; checks: string[]; issue: number | null; branch: string }): string {
  return [
    `The default branch \`${o.base}\` of ${o.repo} is red at ${o.sha.slice(0, 7)}. These checks fail: ${o.checks.map((c) => '`' + c + '`').join(', ')}.`,
    `Every open PR inherits this failure, so nothing else can merge until it is fixed. You are on a fresh branch \`${o.branch}\` from \`${o.base}\`.`,
    '',
    'Do this:',
    `1. Read the failing logs: ${forge().branchCiLogs(o.repo, o.base)}.`,
    '2. Find the root cause. Reproduce it locally where you can, then fix it with the smallest change. Follow the repo\'s CLAUDE.md.',
    '3. Never skip, disable, quarantine or weaken a test to get green. A timeout raised for a slow step must say why in a comment.',
    `4. Run the repo's fast checks on what you changed, commit, push \`${o.branch}\`, and open a PR to \`${o.base}\` titled "Fix ${o.base}: <what broke>"${o.issue ? `, whose description starts with "Closes #${o.issue}"` : ''} and says what failed, why, and how you checked the fix.`,
    `5. Add the \`${MAIN_FIX_LABEL}\` label to the PR. Then stop. Don't merge it.`,
    `If the failure is outside the repo (an outage, an expired secret, a runner problem), open no PR: say exactly what ${owner()} must do in your final message, then stop.`,
  ].join('\n');
}

export function mainFixResumePrompt(pr: number, failing: string[]): string {
  return `Your ${prRef(pr)} fails these checks: ${failing.map((c) => '`' + c + '`').join(', ')}. Read their logs with ${forge().ciLogs(pr)}, fix the root cause, run the fast checks, and push to the same branch. Never skip or weaken a test. Then stop.`;
}

/**
 * The default branch's check runs that decide whether it is red or still running: the ones its rules require,
 * or all of them when its rules require none.
 */
export function requiredRuns<T extends { name: string }>(runs: T[], required: string[]): T[] {
  // Required checks that haven't reported yet (a push's deploy job can fail before CI finishes) mean "still running",
  // never "red because of the other jobs".
  return required.length ? runs.filter((r) => required.includes(r.name)) : runs;
}

/** Whether the default branch's checks are still running: a required check that hasn't finished (or reported yet), or with no rules, any run. */
export function checksPending(runs: { name: string; status: string }[], required: string[]): boolean {
  if (required.length) {
    // A required check that only runs on pull requests (a security scan, say) never reports on the default branch, so
    // only the required checks this commit has reported are awaited; none reported yet still means pending.
    const reported = runs.filter((r) => required.includes(r.name));
    return !reported.length || reported.some((r) => r.status !== 'completed');
  }
  return !runs.length || runs.some((r) => r.status !== 'completed');
}

/* ---------- 2. slow or flaky checks ---------- */

/** Aggregate checks that only report the result of others: never a reason on their own. */
const AGGREGATES = /^(ci-ok|security|all-checks|required)$/i;

/**
 * Re-run a PR's failed jobs once (per head) instead of waking its agent: when every failing check, other than the
 * aggregates, passes on the default branch. A check that fails on the default branch too is that branch's problem
 * (the main fixer's), and a second failure on the same head goes to the agent.
 */
export function shouldRerun(o: { failing: string[]; mainPassing: string[]; rerunShas: string[]; sha: string }): boolean {
  const real = o.failing.filter((c) => !AGGREGATES.test(c));
  return real.length > 0 && !o.rerunShas.includes(o.sha) && real.every((c) => o.mainPassing.includes(c));
}

export interface Flake { check: string; pr: number; at: number }

/**
 * Note that these checks flaked on a PR (failed, then passed on the re-run of the same head). Returns the flakes
 * within the window, and the checks to stabilize: two or more PRs in the window, and not reported in the last week.
 */
export function recordFlakes(o: { flakes: Flake[]; checks: string[]; pr: number; now: number; reported: Record<string, number>; windowMs?: number; reportEveryMs?: number }):
  { flakes: Flake[]; stabilize: string[] } {
  const windowMs = o.windowMs ?? 24 * 3_600_000;
  const reportEveryMs = o.reportEveryMs ?? 7 * 24 * 3_600_000;
  const flakes = [...o.flakes.filter((f) => f.at > o.now - windowMs), ...o.checks.filter((c) => !AGGREGATES.test(c)).map((check) => ({ check, pr: o.pr, at: o.now }))];
  const stabilize = [...new Set(o.checks)].filter((c) => {
    if (AGGREGATES.test(c)) return false;
    const prs = new Set(flakes.filter((f) => f.check === c).map((f) => f.pr));
    return prs.size >= 2 && !((o.reported[c] ?? 0) > o.now - reportEveryMs);
  });
  return { flakes, stabilize };
}

export function flakyIssueBody(check: string, flakes: Flake[], repo: string): string {
  const prs = [...new Set(flakes.filter((f) => f.check === check).map((f) => f.pr))];
  return [
    `The CI check \`${check}\` failed and then passed on a re-run of the same commit on ${prs.length} PRs in the last day: ${prs.map((p) => '#' + p).join(', ')}. The default branch passes it, so the check is flaky or too slow for busy runners, and it fails PRs that don't touch it.`,
    '',
    '## Acceptance criteria',
    `- [ ] The root cause is found from the failed runs' logs (${forge().branchCiLogs(repo, '<branch>')} on those ${forge().pr}s).`,
    '- [ ] The test or job is fixed so it passes reliably under load. A timeout may be raised only with a comment saying why the step is slow.',
    '- [ ] No test is skipped, disabled, quarantined or weakened.',
    '',
    'Opened by the Mission Control orchestrator.',
  ].join('\n');
}

/* ---------- 3. auto-merge ---------- */

export const HOLD_LABEL = 'mc:hold';

/**
 * Paths the orchestrator never merges on its own (the maintainer's rule: "app code only"): infrastructure, CI and deploy
 * workflows, database migrations, payment, billing and PCI code, and the documents the maintainer and the design side own.
 * A repo adds its own with `agents.autoMerge.protect`.
 */
export const DEFAULT_PROTECT = [
  'infra/**', '.github/**', '**/Dockerfile*', '**/docker-compose*',
  '**/migrations/**', '**/alembic/**',
  '**/payments/**', '**/payment/**', '**/gateway*/**', '**/billing/**', '**/ledger/**', '**/refunds/**', '**/pci/**',
  'docs/product/**', 'docs/design/**', 'docs/engineering/**', 'CLAUDE.md', '**/CLAUDE.md', '.claude/**', 'AGENTS.md',
];

export interface AutoMergeConfig {
  /** Merge PRs that meet every safeguard without the maintainer. Off unless the repo turns it on. */
  enabled?: boolean;
  /** More paths that always need the maintainer (globs: `*` within a folder, `**` across folders). */
  protect?: string[];
  /**
   * Built-in globs (DEFAULT_PROTECT entries, written exactly as there) that this repo lets the orchestrator merge
   * on its own, e.g. `"**\/migrations/**"`. It can only release built-in entries: `protect` always wins.
   */
  allow?: string[];
}

/** The paths that need the maintainer for this repo: the built-in list minus `allow`, plus the repo's own `protect`. */
export function autoMergeProtect(cfg: AutoMergeConfig | undefined): string[] {
  const allow = new Set(cfg?.allow ?? []);
  return [...DEFAULT_PROTECT.filter((g) => !allow.has(g)), ...(cfg?.protect ?? [])];
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** The PR's files that need the maintainer to merge. */
export function protectedFiles(files: string[], globs: string[]): string[] {
  const res = globs.map(globToRegExp);
  return files.filter((f) => res.some((r) => r.test(f)));
}

export interface MergeObservation {
  enabled: boolean;
  /** The run's state: only `ready` (three reviews passed on this head, CI green) can merge. */
  state: string;
  reviewedSha: string | null;
  headSha: string;
  headBranch: string;
  ci: { ok: boolean; failing: string[] } | null;
  behind: boolean;
  conflict: boolean;
  /** Labels on the issue and the PR. */
  labels: string[];
  files: string[];
  protect: string[];
  /** The maintainer's comments the agent hasn't handled yet. */
  peNotes: number;
  /** The default branch's own checks: failing, or still running (none reported yet counts as running). */
  main: { failing: string[]; pending: boolean };
}

/** Whether the orchestrator merges this PR now, and why not. Every safeguard must hold. */
export function mergeCheck(o: MergeObservation): { merge: boolean; why: string; maintainer?: boolean } {
  const no = (why: string) => ({ merge: false, why });
  // Reasons that only the maintainer can clear: the PR waits for them, not for the orchestrator.
  const theirs = (why: string) => ({ merge: false, why, maintainer: true });
  if (!o.enabled) return theirs('auto-merge is off');
  if (o.state !== 'ready') return no('not ready');
  if (o.reviewedSha !== o.headSha) return no('the reviews are for another commit');
  if (!o.ci?.ok) return no('CI is not green');
  if (o.behind || o.conflict) return no('not up to date with the base branch');
  if (o.labels.includes(HOLD_LABEL)) return theirs(`${owner()} put ${HOLD_LABEL} on it`);
  if (o.peNotes > 0) return theirs(`${owners()} latest comments aren't handled yet`);
  if (o.headBranch === 'mc/decisions') return theirs(`the decisions log is merged by ${owner()}`);
  const prot = protectedFiles(o.files, o.protect);
  if (prot.length) return theirs(`it changes ${prot.length === 1 ? prot[0] : `${prot.length} files ${owner()} merges (${prot.slice(0, 3).join(', ')}${prot.length > 3 ? ', …' : ''})`}`);
  if (o.main.failing.length) return no(`the base branch is red (${o.main.failing.join(', ')})`);
  if (o.main.pending) return no("the base branch's checks are still running");
  return { merge: true, why: 'every safeguard holds' };
}
