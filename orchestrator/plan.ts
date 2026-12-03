/**
 * The orchestrator's decisions, as pure functions so they can be tested without GitHub or Claude.
 * index.ts gathers observations, calls these, and carries out what they return.
 */
import type { AgentState, ReviewKind, Verdict } from '../shared/agents';
import { REVIEW_KINDS, agentThread, owner, type ThreadComment } from '../shared/agents';
import { shouldRerun } from './autopilot';

export interface Run {
  issue: number;
  key: string;
  title: string;
  name: string;
  branch: string;
  dir: string;
  state: AgentState;
  /** Review/CI fix rounds used so far. */
  round: number;
  since: string;
  sessionId: string | null;
  /** Log of the author agent's current claude process. */
  log: string;
  pid: number | null;
  pr: number | null;
  /** PR head commit the current reviews are for. */
  reviewedSha: string | null;
  reviews: Partial<Record<ReviewKind, { pid: number | null; log: string; verdict: Verdict; findings?: Finding[] }>>;
  note?: string;
  /** Every review verdict so far, so later rounds' fresh reviewers know what was already found. */
  history?: { round: number; kind: ReviewKind; verdict: Verdict; findings: Finding[] }[];
  /** Model and effort the issue asked for with mc:model:* and mc:effort:* labels when it started; they beat the repo's. */
  model?: string;
  effort?: string;
  /** The maintainer's comments not yet passed to the author agent. */
  peNotes?: string[];
  /** The author already got its one "you stopped without a PR" nudge since the maintainer last answered. */
  nudged?: boolean;
  /** Claude's usage limit stopped the author: resume its session once the limit resets. */
  limitResume?: boolean;
  /** Claude runs for this issue since the maintainer last replied, review rounds per head commit, and a railguard stop. */
  runs?: number;
  reviewRounds?: Record<string, number>;
  halted?: string;
  /** Its PR was fixed outside the repair queue because the issue is a next:N priority (noted once). */
  fastLaned?: boolean;
  /** This run holds the repair queue's lock (the mc:repairing label). */
  repairing?: boolean;
  /** The reviewed head the orchestrator asked GitHub to merge the base branch into, and the synced head it announced. */
  syncFrom?: string;
  /** Heads whose reviewers were started again after one hung (once per head). */
  reviewRestarts?: string[];
  syncedSha?: string;
  syncNoted?: string;
  /** Heads whose failed jobs the orchestrator re-ran once, and the checks it re-ran on the latest. */
  rerunShas?: string[];
  rerun?: { sha: string; checks: string[] };
  /** Why auto-merge last held this PR, as noted. */
  mergeWhy?: string;
}
export interface Finding { title: string; detail: string; where?: string }

/** What the orchestrator saw on this check, for one run. */
export interface Observation {
  authorAlive: boolean;
  /** Final result line of the author's log, once its claude process has finished. */
  authorResult: AuthorResult | null;
  /** The agent's latest agent-question comment on the issue that the maintainer hasn't answered yet. */
  question?: string | null;
  /** Minutes since the author's log last changed. */
  quietMinutes: number;
  issueClosed: boolean;
  pr: { number: number; state: 'open' | 'closed' | 'merged'; headSha: string } | null;
  /** null while checks are still running. */
  ci: { ok: boolean; failing: string[] } | null;
  reviewers: Partial<Record<ReviewKind, { alive: boolean; result: { verdict: 'pass' | 'fail'; findings: Finding[] } | null; /** It went quiet too long and was stopped. */ stalled?: boolean }>>;
  /** The PR conflicts with its base branch. */
  conflict?: boolean;
  /** The PR is behind its base branch, and the base branch's rules require it to be up to date before merging. */
  behind?: boolean;
  /** Parents of the PR head, read only when the head may be the orchestrator's own merge of the base branch. */
  headParents?: string[];
  /** Checks that passed on the default branch's head, for telling a flaky check from a real failure. */
  mainPassing?: string[];
  /** Claude's usage limit stopped a run: when it resets (ms), and which reviewers it stopped. */
  limitedUntil?: number | null;
  limitedReviews?: ReviewKind[];
  /** Nobody holds the issue's claim any more (no assignee, no in-progress label): the agent ran release.sh. */
  released?: boolean;
}
export interface AuthorResult { ok: boolean; sessionId: string | null; text: string; /** Commands the agent's session refused to run. */ denied?: string[] }
export interface Limits { maxFixRounds: number; stallMinutes: number }

export type Action =
  | { do: 'state'; state: AgentState; note?: string; /** This note announces the synced head with this sha. */ synced?: string }
  | { do: 'review'; sha: string; restart?: boolean }
  | { do: 'resume'; prompt: string; nextRound: boolean; nudge?: boolean; /** A fix for a failing PR: waits its turn in the repair queue. */ repair?: boolean }
  | { do: 'record-reviews'; results: Partial<Record<ReviewKind, { verdict: 'pass' | 'fail'; findings: Finding[] }>> }
  | { do: 'sync'; sha: string }
  | { do: 'carry'; sha: string }
  | { do: 'rerun'; sha: string; checks: string[] }
  | { do: 'flake'; checks: string[] }
  | { do: 'finish'; note?: string };

/** Decide the next steps for one running issue. */
export function step(run: Run, o: Observation, lim: Limits): Action[] {
  if (o.issueClosed || o.pr?.state === 'merged') return [{ do: 'finish' }];
  if (o.pr?.state === 'closed') return run.state === 'needs-you' ? [] : [{ do: 'state', state: 'needs-you', note: `PR #${o.pr.number} was closed without merging.` }];

  // The author agent is still running.
  if (o.authorAlive) {
    if (o.quietMinutes >= lim.stallMinutes && run.state !== 'stalled') return [{ do: 'state', state: 'stalled', note: `No output for ${Math.round(o.quietMinutes)} minutes.` }];
    if (o.quietMinutes < lim.stallMinutes && run.state === 'stalled') return [{ do: 'state', state: run.round ? 'fixing' : 'working' }];
    return [];
  }

  // The author has stopped without a PR. A question or a refused command goes straight to the maintainer, with the
  // agent's own words on the issue; otherwise it gets one nudge, then goes to the maintainer.
  if (!o.pr) {
    // An issue that asks for no PR (a review or research task) ends when the agent releases it, leaving it open for the maintainer.
    const released = o.released && !o.question ? [{ do: 'finish' as const, note: `The agent posted its work and released the issue without a pull request, as the issue asks. The issue stays open for ${owner()} to review and close.` }] : null;
    if (run.state === 'needs-you') return released ?? [];
    const res = o.authorResult;
    if (res?.denied?.length) {
      return [{ do: 'state', state: 'needs-you', note: `The agent's session refused to run ${res.denied.map((d) => '`' + d + '`').join(', ')}, so it couldn't finish. Allow these commands in the repo's \`agents.claudeArgs\` (or \`.claude/settings.json\`), then reply here to resume it.${lastWords(res)}` }];
    }
    if (o.question) return [{ do: 'state', state: 'needs-you', note: `The agent has a question:\n\n${quote(o.question)}\n\nReply on this issue to answer it; the agent resumes with your answer.` }];
    if (released) return released;
    if (res?.ok && !run.nudged) return [{ do: 'resume', nextRound: false, nudge: true, prompt: nudgePrompt(run.issue) }];
    return [{ do: 'state', state: 'needs-you', note: (res?.ok === false ? 'The agent stopped with an error.' : 'The agent stopped without opening a pull request.') + lastWords(res) }];
  }

  // A PR exists. Review every new head commit with three fresh reviewers.
  const sha = o.pr.headSha;
  if (run.reviewedSha !== sha) return isOwnSync(run, o) ? [{ do: 'carry', sha }] : [{ do: 'review', sha }];

  // A reviewer that hung was stopped: start fresh reviewers on this head once; a second hang counts as a crash below.
  if (REVIEW_KINDS.some((k) => o.reviewers[k]?.stalled) && !(run.reviewRestarts ?? []).includes(sha)) return [{ do: 'review', sha, restart: true }];
  const running = REVIEW_KINDS.filter((k) => o.reviewers[k]?.alive);
  const results: Partial<Record<ReviewKind, { verdict: 'pass' | 'fail'; findings: Finding[] }>> = {};
  for (const k of REVIEW_KINDS) {
    const r = o.reviewers[k]?.result;
    if (r) results[k] = r;
    else if (!o.reviewers[k]?.alive && run.reviews[k]?.verdict === 'running') results[k] = { verdict: 'fail', findings: [{ title: 'Reviewer crashed', detail: 'The reviewer stopped without a verdict. Treating this as a failed review so a person looks.' }] };
  }
  const newly = REVIEW_KINDS.filter((k) => results[k] && run.reviews[k]?.verdict !== results[k]!.verdict);
  const acts: Action[] = newly.length ? [{ do: 'record-reviews', results }] : [];
  // The re-run of this head went green: those checks flaked.
  if (o.ci?.ok && run.rerun?.sha === sha) acts.push({ do: 'flake', checks: run.rerun.checks });
  if (running.length || REVIEW_KINDS.some((k) => !results[k] && run.reviews[k]?.verdict !== 'pass' && run.reviews[k]?.verdict !== 'fail')) {
    return run.state === 'reviewing' ? acts : [...acts, { do: 'state', state: 'reviewing' }];
  }

  const failed = REVIEW_KINDS.filter((k) => (results[k]?.verdict ?? run.reviews[k]?.verdict) === 'fail');
  const conflict = !!o.conflict;
  // A reviewed PR whose CI reruns after the orchestrator merged the base branch in stays ready (its slot stays free).
  if (!failed.length && o.ci === null && !conflict) return run.state === 'reviewing' || run.state === 'ready' ? acts : [...acts, { do: 'state', state: 'reviewing', note: 'Reviews passed; waiting for CI.' }];
  const ciRed = !!o.ci && !o.ci.ok;
  if (!failed.length && !ciRed && !conflict) {
    // Only behind the base branch, which must be up to date to merge: merge it in. That doesn't need new reviews.
    if (o.behind) {
      const st: Action[] = run.state === 'ready' ? [] : [{ do: 'state', state: 'ready' }];
      return run.syncFrom === sha ? [...acts, ...st] : [...acts, ...st, { do: 'sync', sha }];
    }
    if (run.state !== 'ready') return [...acts, { do: 'state', state: 'ready', note: 'All three reviewers passed and CI is green. Ready for you to merge.' }];
    if (run.reviewedSha && run.reviewedSha === run.syncedSha && run.syncNoted !== sha) {
      return [...acts, { do: 'state', state: 'ready', note: 'Merged the latest base branch into the PR (no code change of its own, so the reviews still stand) and CI is green again. Ready for you to merge.', synced: sha }];
    }
    return acts;
  }

  if (run.state === 'needs-you') return acts;
  // Only CI failed, on checks that pass on the default branch: re-run the failed jobs once before waking the agent.
  if (ciRed && !failed.length && !conflict && shouldRerun({ failing: o.ci!.failing, mainPassing: o.mainPassing ?? [], rerunShas: run.rerunShas ?? [], sha })) {
    return [...acts, { do: 'rerun', sha, checks: o.ci!.failing }];
  }
  // A conflict alone (main moved on) is not a failed round: merging main in doesn't use up a fix round.
  const realFailure = failed.length > 0 || ciRed;
  if (realFailure && run.round >= lim.maxFixRounds) {
    return [...acts, { do: 'state', state: 'needs-you', note: `Still failing after ${run.round} fix rounds: ${[...failed.map((k) => k + ' review'), ...(ciRed ? ['CI'] : []), ...(conflict ? ['merge conflict'] : [])].join(', ')}.` }];
  }
  const all = { ...Object.fromEntries(REVIEW_KINDS.map((k) => [k, run.reviews[k]?.findings ? { verdict: run.reviews[k]!.verdict, findings: run.reviews[k]!.findings } : undefined])), ...results };
  return [...acts, { do: 'resume', nextRound: realFailure, repair: true, prompt: fixPrompt(run.issue, o.pr.number, all as typeof results, failed, ciRed ? o.ci!.failing : [], conflict) }];
}

/**
 * The PR that closes an issue, for a run whose PR is on a different branch than the agent's own (an agent that
 * took over a PR opened from another session, such as a PR opened by hand that closes the issue). Open PRs come first, then merged.
 */
export function closingPr<T extends { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; body?: string }>(issue: number, prs: T[]): T | null {
  const re = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${issue}\\b`, 'i');
  const hits = prs.filter((p) => re.test(p.body ?? ''));
  return hits.find((p) => p.state === 'OPEN') ?? hits.find((p) => p.state === 'MERGED') ?? null;
}

export interface SyncCandidate { number: number; draft: boolean; /** GitHub says it is only behind the base: no conflict. */ behind: boolean; ci: Observation['ci'] }
/**
 * The open PRs no agent run owns (the maintainer's own, ones opened from other sessions) whose base branch should be merged in:
 * not drafts, only behind (no conflict), and green on their current head, so each one is synced at most once per move
 * of the base branch and never while its last sync's CI is still running. Oldest first, at most `max` per pass.
 */
export function behindPrs(prs: SyncCandidate[], owned: number[], mainPassing: boolean, max: number): number[] {
  if (!mainPassing) return [];
  return prs.filter((p) => !p.draft && p.behind && p.ci?.ok && !owned.includes(p.number)).map((p) => p.number).sort((a, b) => a - b).slice(0, max);
}

/**
 * A PR's CI from `gh pr checks`: null while anything is pending, and also when no check has reported. An empty list
 * is a head whose workflows haven't started yet, or a failed `gh` call, never a green CI.
 */
export function prCi(checks: { name: string; bucket: string }[]): Observation['ci'] {
  if (!checks.length || checks.some((c) => c.bucket === 'pending')) return null;
  const failing = checks.filter((c) => c.bucket === 'fail').map((c) => c.name);
  return { ok: !failing.length, failing };
}

/**
 * The new head is the merge GitHub made when the orchestrator asked it to update the branch: its first parent is the
 * reviewed head, so the only change is the base branch, and the reviews carry over.
 */
export function isOwnSync(run: Run, o: Observation): boolean {
  const p = o.headParents;
  return !!run.syncFrom && run.syncFrom === run.reviewedSha && !o.authorAlive && p?.length === 2 && p[0] === run.syncFrom;
}

const quote = (t: string) => t.trim().split('\n').map((l) => '> ' + l).join('\n');
/** The agent's final message, so what it said is on the issue and not only in a log on the Mac. */
function lastWords(res: AuthorResult | null): string {
  const t = res?.text?.trim();
  return t ? `\n\nThe agent's last message:\n\n${quote(t.length > 3_000 ? t.slice(0, 3_000) + '\n…' : t)}` : '';
}
export function nudgePrompt(issue: number): string {
  return `You stopped without opening a pull request. If the work is done, run the checks, push, and open the PR now (it must say "Closes #${issue}"), then post an "agent-log:" comment on the issue saying what you did. If the issue says not to open a PR (a review or research task), finish what its "Done when" asks, then release it with \`scripts/agent/release.sh ${issue}\`. If something blocks you, post an "agent-question:" comment on the issue that says exactly what you need from ${owner()}, then stop.`;
}

/** The latest agent-question comment that no hand-written comment from the maintainer has answered yet. */
export function openQuestion(cs: ThreadComment[]): string | null {
  return agentThread(cs).question?.body ?? null;
}

export function fixPrompt(issue: number, pr: number, results: Partial<Record<ReviewKind, { verdict: string; findings: Finding[] }>>, failed: ReviewKind[], ci: string[], conflict = false): string {
  const parts = [`Three independent reviewers and CI checked PR #${pr} for issue #${issue}. Fix every blocking finding below, run the checks, push to the same branch, and reply on the PR with what you changed, starting the comment with "agent-reply:". If you disagree with a finding, say why in that reply instead of changing the code; the next reviewers will read it.`];
  if (conflict) parts.push(`\n## Merge conflict with the base branch\nPR #${pr} no longer merges cleanly. Fetch the base branch and merge it into your branch (never rebase or force-push), resolve every conflict keeping the intent of both sides, follow the repo's rules for lockfiles, generated files and migrations, and run the checks before you push. Do this first: CI and reviews run on the merged result.`);
  for (const k of failed) {
    parts.push(`\n## ${k.toUpperCase()} review: blocking findings`);
    for (const f of results[k]?.findings ?? []) parts.push(`- **${f.title}**${f.where ? ` (${f.where})` : ''}: ${f.detail}`);
  }
  if (ci.length) parts.push(`\n## CI is failing\n${ci.map((c) => `- ${c}`).join('\n')}\nRead the logs with \`gh pr checks ${pr}\` and \`gh run view --log-failed\`.`);
  return parts.join('\n');
}

/** An issue's place in the "do next" list: N from its `next:N` label (1 is first), or Infinity without one. */
export function nextRank(labels: string[]): number {
  const ns = labels.map((l) => l.match(/^next:(\d+)$/)?.[1]).filter((x): x is string => !!x).map(Number);
  return ns.length ? Math.min(...ns) : Infinity;
}

/** Which queued issues to start now: unblocked ones, `next:N` issues first (lowest N), then the oldest request, up to the free slots. */
export function pickStarts(queue: { issue: number; requestedAt: string; waitingOn: number[]; rank?: number }[], free: number): number[] {
  return queue.filter((q) => !q.waitingOn.length).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.requestedAt.localeCompare(b.requestedAt)).slice(0, Math.max(0, free)).map((q) => q.issue);
}

/**
 * How many new runs may start: free agent slots, but never more runs (each keeps a worktree until its PR merges,
 * even while it waits for review or for the maintainer) than the start command allows; a start script may refuse a tenth worktree, say.
 */
export function freeSlots(o: { maxParallel: number; busy: number; runs: number; maxWorktrees: number }): number {
  return Math.max(0, Math.min(o.maxParallel - o.busy, o.maxWorktrees - o.runs));
}

/** Runs that hold an agent slot (a live author process or one about to get one). */
export const BUSY: AgentState[] = ['starting', 'working', 'fixing', 'reviewing', 'stalled'];

/**
 * The note typed in Mission Control's Send to Claude dialog, from the agent-request comment, or undefined. The server
 * writes it as a quote under "**Note for the agent:**".
 */
export function requestNote(body: string): string | undefined {
  return body.split(/\*\*Note for the agent:\*\*/)[1]?.split('\n').map((l) => l.replace(/^> ?/, '')).join('\n').trim();
}

/** Parse what the repo's start command printed: a "Ready:" line or MC_* lines. */
export function parseStartOutput(out: string): { dir: string; branch: string; name: string } | null {
  const m = out.match(/Ready: #\d+ in (.+?) on (\S+), as agent (\S+)/);
  if (m) return { dir: m[1], branch: m[2], name: m[3] };
  const kv = (k: string) => out.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1].trim();
  const dir = kv('MC_DIR'), branch = kv('MC_BRANCH');
  return dir && branch ? { dir, branch, name: kv('MC_AGENT') ?? 'agent' } : null;
}

/** The last stream-json result line of a claude log, if the run has finished. */
export function parseResult(log: string): AuthorResult | null {
  const lines = log.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
    try {
      const j = JSON.parse(lines[i]) as { type?: string; subtype?: string; is_error?: boolean; session_id?: string; result?: string; permission_denials?: { tool_name?: string; tool_input?: { command?: string } }[] };
      if (j.type !== 'result') continue;
      const denied = [...new Set((j.permission_denials ?? []).map((d) => (d.tool_input?.command ? d.tool_input.command.split('\n')[0].slice(0, 80) : d.tool_name ?? '')).filter(Boolean))].slice(0, 10);
      return { ok: j.subtype === 'success' && !j.is_error, sessionId: j.session_id ?? null, text: j.result ?? j.subtype ?? '', ...(denied.length ? { denied } : {}) };
    } catch { /* not JSON */ }
  }
  return null;
}
/** The session id from a claude stream-json log (its first init line). */
export function parseSessionId(log: string): string | null {
  for (const line of log.split('\n', 20)) {
    try { const j = JSON.parse(line) as { type?: string; session_id?: string }; if (j.session_id) return j.session_id; } catch { /* skip */ }
  }
  return null;
}

/** A reviewer's verdict: the last ```json block in its final answer. */
export function parseVerdict(text: string): { verdict: 'pass' | 'fail'; findings: Finding[] } | null {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  const raw = blocks.length ? blocks[blocks.length - 1][1] : text.slice(text.lastIndexOf('{"verdict"'));
  try {
    const j = JSON.parse(raw) as { verdict?: string; blocking?: Finding[] };
    if (j.verdict !== 'pass' && j.verdict !== 'fail') return null;
    const findings = (j.blocking ?? []).filter((f) => f && typeof f.title === 'string').map((f) => ({ title: f.title, detail: String(f.detail ?? ''), where: f.where ? String(f.where) : undefined }));
    // A "pass" that still lists blocking findings is a fail.
    return { verdict: j.verdict === 'pass' && !findings.length ? 'pass' : 'fail', findings };
  } catch { return null; }
}

/** The effort level for a claude run, unless its arguments already set one. */
export function withEffort(args: string[], effort: string | undefined): string[] {
  if (!effort || args.some((a) => a === '--effort' || a.startsWith('--effort='))) return args;
  return [...args, '--effort', effort];
}

/** The model for a claude run, unless its arguments already set one. */
export function withModel(args: string[], model: string | undefined): string[] {
  if (!model || args.some((a) => a === '--model' || a.startsWith('--model='))) return args;
  return [...args, '--model', model];
}

/** Set a flag's value, replacing any value the arguments already give it (--flag v or --flag=v). */
export function setArg(args: string[], flag: string, value: string | undefined): string[] {
  if (!value) return args;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) { i++; continue; }
    if (args[i].startsWith(flag + '=')) continue;
    out.push(args[i]);
  }
  return [...out, flag, value];
}

/** An issue's author run: the repo's arguments, with the issue's own model and effort (mc:model:*, mc:effort:*) winning. */
export function authorArgs(args: string[], o: { model?: string; effort?: string }): string[] {
  return setArg(setArg(args, '--effort', o.effort), '--model', o.model);
}

/**
 * The start command failed because another agent claimed the issue first: with several orchestrator hosts
 * (the Mac and EC2) both may try to start the same queued issue, and the repo's claim decides. The loser
 * leaves the issue alone instead of marking it "needs you".
 */
/** The start command stopped because every worktree slot is taken: the issue stays queued and starts once one frees up. */
export function noWorktreeSlot(output: string): boolean {
  return /worktrees are already running/i.test(output);
}

export function lostClaim(output: string): boolean {
  return /already claimed by|was claimed first by/i.test(output);
}

/** Which heartbeat issue is this host's: the one whose status names this host, else none (a new one is made). */
export function ownStatusIssue(issues: { number: number; host: string | null }[], host: string): number | null {
  return issues.find((i) => i.host === host)?.number ?? null;
}

/**
 * When Claude's plan limit stopped a run ("You've hit your 5-hour limit · resets 9am (UTC)"), the time to try
 * again: the reset time when it names one in UTC, otherwise 15 minutes from now. null for any other result.
 * Only a short final message counts, so a review that merely discusses rate limits is never mistaken for one.
 */
export function usageLimit(text: string | null | undefined, now = Date.now()): number | null {
  const t = (text ?? '').trim();
  if (!t || t.length > 300 || !/(hit|reached) your .{0,30}limit|usage limit reached/i.test(t)) return null;
  const m = t.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i);
  if (!m) return now + 15 * 60_000;
  const d = new Date(now);
  d.setUTCHours((Number(m[1]) % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0), Number(m[2] ?? 0) + 1, 0, 0);
  if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1);
  return d.getTime();
}
export const LIMIT_RESUME_PROMPT = "Claude's usage limit stopped you part-way. It has reset now: carry on with the issue from where you stopped.";

/** Railguards against runaway loops: per issue, per head commit, and per host per hour. */
export interface Budget { maxRunsPerIssue: number; maxReviewsPerCommit: number; maxRunsPerHour: number }
export const DEFAULT_BUDGET: Budget = { maxRunsPerIssue: 30, maxReviewsPerCommit: 2, maxRunsPerHour: 60 };
/**
 * Why a new Claude run must not start, or null. `runs` counts this issue's Claude runs (each reviewer is one),
 * `reviews` counts review rounds per head commit, and `recent` holds this host's launch times.
 */
export function overBudget(
  r: { runs?: number; reviewRounds?: Record<string, number> } | null, kind: 'author' | 'review' | 'other', cost: number, sha: string | null,
  recent: number[], b: Budget, now = Date.now(),
): { scope: 'issue' | 'host'; why: string; until?: number } | null {
  const hour = recent.filter((t) => t > now - 3_600_000);
  if (hour.length + cost > b.maxRunsPerHour) {
    return { scope: 'host', why: `this host started ${hour.length} Claude runs in the last hour (limit ${b.maxRunsPerHour})`, until: Math.min(...hour) + 3_600_000 };
  }
  if (!r) return null;
  if ((r.runs ?? 0) + cost > b.maxRunsPerIssue) return { scope: 'issue', why: `this issue has used ${r.runs ?? 0} Claude runs (limit ${b.maxRunsPerIssue} until you reply)` };
  if (kind === 'review' && sha && (r.reviewRounds?.[sha] ?? 0) >= b.maxReviewsPerCommit) {
    return { scope: 'issue', why: `commit ${sha.slice(0, 7)} has already been reviewed ${r.reviewRounds![sha]} times without a new push` };
  }
  return null;
}

/** The wait before the next check: back to the base interval after any change, otherwise doubled up to the maximum. */
export function nextInterval(current: number, changed: boolean, base: number, max: number): number {
  return changed ? base : Math.min(Math.max(current, base) * 2, max);
}

/* ---------- the repair queue: one failing PR at a time, across hosts ---------- */

export interface RepairCandidate { issue: number; pr: number; files: string[]; /** Open issues this one blocks. */ blocks: number; /** Its `next:N` label, when it has one. */ rank?: number }

/**
 * The order to fix failing PRs in: first the issues labelled `next:N` (the maintainer's priorities, lowest N first), then the ones
 * other work is waiting on, then the ones whose files overlap
 * least with the other open PRs (fixing them stirs up the fewest new conflicts), then the oldest PR.
 */
export function rankRepairs(cands: RepairCandidate[], openPrs: { number: number; files: string[] }[]): number[] {
  const overlap = (c: RepairCandidate) => openPrs.filter((p) => p.number !== c.pr && p.files.some((f) => c.files.includes(f))).length;
  return [...cands]
    .map((c) => ({ c, o: overlap(c) }))
    .sort((a, b) => (a.c.rank ?? Infinity) - (b.c.rank ?? Infinity) || b.c.blocks - a.c.blocks || a.o - b.o || a.c.pr - b.c.pr)
    .map((x) => x.c.issue);
}

/**
 * Whether the holder of the repair lock gives it up without merging: it needs the maintainer, or its agent has gone quiet
 * (stalled). The others must not wait on a PR nobody is fixing; it queues again when it has something to fix.
 */
export function givesUpLock(state: AgentState): boolean {
  return state === 'needs-you' || state === 'stalled';
}

/**
 * Whether a failing PR skips the repair queue: its issue carries a `next:N` label (the maintainer's priorities), and the base
 * branch is not red. It is fixed at once, next to whichever PR holds the lock, and never takes the lock itself.
 */
export function fastLane(labels: string[], mainFailing: string[]): boolean {
  return !mainFailing.length && Number.isFinite(nextRank(labels));
}

/**
 * Which of this host's issues may have its agent woken to fix its PR now. `holders` are the open issues carrying
 * the repair label (on any host); `mine` are this host's issues; `ranked` this host's waiting repairs, best first.
 * Nothing is fixed while the base branch itself is red: every PR inherits that failure.
 */
export function repairTurn(o: { holders: number[]; mine: number[]; ranked: number[]; mainFailing: string[] }):
  { allow: number | null; take: number | null; why: string } {
  if (o.mainFailing.length) return { allow: null, take: null, why: `The base branch is red (${o.mainFailing.join(', ')}), so no PR is fixed until it is green.` };
  if (o.holders.length) {
    const holder = Math.min(...o.holders);
    return o.mine.includes(holder) ? { allow: holder, take: null, why: `#${holder} is being fixed.` } : { allow: null, take: null, why: `#${holder} is being fixed on another host; the rest wait until it is merged.` };
  }
  const next = o.ranked[0] ?? null;
  return next === null ? { allow: null, take: null, why: '' } : { allow: next, take: next, why: `#${next} is next to be fixed.` };
}

/** The failing check runs of the base branch's head commit. */
export function failingChecks(runs: { name: string; status: string; conclusion: string | null }[]): string[] {
  return [...new Set(runs.filter((r) => r.status === 'completed' && (r.conclusion === 'failure' || r.conclusion === 'timed_out')).map((r) => r.name))];
}

/** A comment on a host's heartbeat issue asking it to restart (from GitHub, or Mission Control's Restart button). */
export function wantsRestart(body: string): boolean {
  return !body.includes('<!-- mc -->') && /^\s*\/?restart\b/i.test(body);
}

/**
 * A comment on a host's heartbeat issue that stops or resumes starting agents on queued issues: "hold" (or "pause")
 * and "resume". Work already under way (fixes, reviews, merges, the main fixer) carries on either way.
 */
export function startsCommand(body: string): 'hold' | 'resume' | null {
  if (body.includes('<!-- mc -->')) return null;
  const m = body.match(/^\s*\/?(hold|pause|resume)\b/i);
  return m ? (m[1].toLowerCase() === 'resume' ? 'resume' : 'hold') : null;
}

/** Whether a change to the orchestrator's own repo needs a restart to take effect: its code, or its dependencies. */
export function codeChanged(files: string[]): boolean {
  return files.some((f) => /^(orchestrator|shared)\//.test(f) || /^package(-lock)?\.json$/.test(f));
}

/**
 * Check runs from the REST API as `gh pr checks` buckets. gh's own commands go through GraphQL, whose hourly limit
 * the orchestrator used up on 2026-11-29 (every PR then looked like it was still waiting for CI). The latest run of
 * each check counts, so a re-run that passed replaces the failure.
 */
export function checkBuckets(runs: { id: number; name: string; status: string; conclusion: string | null }[]): { name: string; bucket: string }[] {
  const latest = new Map<string, (typeof runs)[number]>();
  for (const r of runs) if (!latest.has(r.name) || latest.get(r.name)!.id < r.id) latest.set(r.name, r);
  const bucket = (r: (typeof runs)[number]) => r.status !== 'completed' ? 'pending'
    : r.conclusion === 'success' || r.conclusion === 'neutral' ? 'pass'
    : r.conclusion === 'skipped' ? 'skipping'
    : r.conclusion === 'cancelled' ? 'cancel'
    : 'fail';
  return [...latest.values()].map((r) => ({ name: r.name, bucket: bucket(r) }));
}

export interface RestPull { number: number; state: string; merged_at: string | null; draft?: boolean; body?: string | null; head: { sha: string }; mergeable?: boolean | null; mergeable_state?: string }
/** A REST pull request in the shape the planner reads (the one `gh pr list --json` gave). */
export function restPr(p: RestPull): { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; headRefOid: string; isDraft: boolean; body: string; mergeable: string; mergeStateStatus: string } {
  return {
    number: p.number, state: p.merged_at ? 'MERGED' : p.state === 'open' ? 'OPEN' : 'CLOSED', headRefOid: p.head.sha, isDraft: !!p.draft, body: p.body ?? '',
    mergeable: p.mergeable == null ? 'UNKNOWN' : p.mergeable ? 'MERGEABLE' : 'CONFLICTING', mergeStateStatus: (p.mergeable_state ?? 'unknown').toUpperCase(),
  };
}

/** Whether this process runs inside a systemd system service (from /proc/self/cgroup), which restarts it on exit. */
export function inSystemService(cgroup: string): boolean {
  return /(^|\n)\d*::?[^\n]*\/system\.slice\/[^/\n]+\.service\s*($|\n)/.test(cgroup);
}
