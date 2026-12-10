import { describe, expect, it } from 'vitest';
import { mergeCheck } from './autopilot';
import { givesUpLock, fastLane, failingChecks, rankRepairs, repairTurn, step, type Observation, type Run } from './plan';

const lim = { maxFixRounds: 2, stallMinutes: 30 };
const pr = { number: 90, state: 'open' as const, headSha: 'abc1234def' };
const passed = Object.fromEntries(['spec', 'ui', 'code'].map((k) => [k, { pid: null, log: '', verdict: 'pass' as const, findings: [] }]));
const run = (o: Partial<Run> = {}): Run => ({
  issue: 7, key: 'PAY-3', title: 'PAY-3: Retry', name: 'a-1', branch: 'b', dir: '/w', state: 'ready', round: 2, since: '', sessionId: 's',
  log: '', pid: null, pr: 90, reviewedSha: pr.headSha, reviews: passed, ...o,
});
const obs = (o: Partial<Observation> = {}): Observation => ({
  authorAlive: false, authorResult: null, quietMinutes: 0, issueClosed: false, pr, ci: { ok: true, failing: [] }, reviewers: {}, ...o,
});

describe('step: merge conflicts', () => {
  it('sends a ready PR that now conflicts back to its agent, as a repair that uses no fix round', () => {
    const [a] = step(run(), obs({ conflict: true }), lim);
    expect(a).toMatchObject({ do: 'resume', repair: true, nextRound: false });
    expect((a as { prompt: string }).prompt).toContain('Merge conflict with the base branch');
    expect((a as { prompt: string }).prompt).toContain('never rebase or force-push');
  });
  it('marks review and CI fix rounds as repairs too', () => {
    const [a] = step(run({ round: 0, state: 'reviewing' }), obs({ ci: { ok: false, failing: ['web'] } }), lim);
    expect(a).toMatchObject({ do: 'resume', repair: true, nextRound: true });
  });
  it('still hands a PR to the maintainer after its last fix round, naming the conflict', () => {
    expect(step(run(), obs({ conflict: true, ci: { ok: false, failing: ['web'] } }), lim))
      .toEqual([{ do: 'state', state: 'needs-you', note: 'Still failing after 2 fix rounds: CI, merge conflict.' }]);
  });
});

describe('rankRepairs: which failing PR to fix first', () => {
  it('puts an issue labelled next:N ahead of everything else', () => {
    expect(rankRepairs([{ issue: 13, pr: 3, files: ['c.ts'], blocks: 2 }, { issue: 139, pr: 9, files: ['c.ts'], blocks: 0, rank: 1 }], [])).toEqual([139, 13]);
  });
  const open = [{ number: 1, files: ['a.ts', 'b.ts'] }, { number: 2, files: ['b.ts'] }, { number: 3, files: ['c.ts'] }, { number: 4, files: ['z.ts'] }];
  it('fixes first what other issues are blocked by', () => {
    expect(rankRepairs([{ issue: 11, pr: 1, files: ['a.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 2 }], open)).toEqual([13, 11]);
  });
  it('then the PR whose files overlap least with the other open PRs', () => {
    expect(rankRepairs([{ issue: 11, pr: 1, files: ['a.ts', 'b.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 0 }], open)).toEqual([13, 11]);
  });
  it('then the oldest PR', () => {
    expect(rankRepairs([{ issue: 14, pr: 4, files: ['z.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 0 }], open)).toEqual([13, 14]);
  });
});

describe('repairTurn: one agent at a time, across hosts', () => {
  it('holds everything while the base branch is red', () => {
    const t = repairTurn({ holders: [], mine: [7], ranked: [7], mainFailing: ['web'] });
    expect(t).toMatchObject({ allow: null, take: null });
    expect(t.why).toContain('web');
  });
  it('lets only the PR holding the lock be fixed until it is merged', () => {
    expect(repairTurn({ holders: [7], mine: [7, 8], ranked: [8], mainFailing: [] })).toMatchObject({ allow: 7, take: null });
    expect(repairTurn({ holders: [5], mine: [7, 8], ranked: [7, 8], mainFailing: [] })).toMatchObject({ allow: null, take: null });
  });
  it('settles a race between hosts on the lowest issue number', () => {
    expect(repairTurn({ holders: [9, 5], mine: [9], ranked: [9], mainFailing: [] })).toMatchObject({ allow: null });
    expect(repairTurn({ holders: [9, 5], mine: [5], ranked: [], mainFailing: [] })).toMatchObject({ allow: 5 });
  });
  it('takes the lock for its best-ranked repair when no one holds it', () => {
    expect(repairTurn({ holders: [], mine: [7, 8], ranked: [8, 7], mainFailing: [] })).toMatchObject({ allow: 8, take: 8 });
    expect(repairTurn({ holders: [], mine: [7], ranked: [], mainFailing: [] })).toMatchObject({ allow: null, take: null });
  });
});

describe('failingChecks', () => {
  it('lists the failed and timed-out checks of a commit, once each', () => {
    expect(failingChecks([
      { name: 'web', status: 'completed', conclusion: 'failure' }, { name: 'web', status: 'completed', conclusion: 'failure' },
      { name: 'api', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'in_progress', conclusion: null },
      { name: 'contract', status: 'completed', conclusion: 'timed_out' }, { name: 'codeql', status: 'completed', conclusion: 'skipped' },
    ])).toEqual(['web', 'contract']);
  });
});

describe('fastLane: a next:N issue does not wait for the repair lock', () => {
  it('lets a priority PR be fixed at once, unless the base branch is red', () => {
    expect(fastLane(['module:auth', 'next:2'], [])).toBe(true);
    expect(fastLane(['module:auth'], [])).toBe(false);
    expect(fastLane(['next:2'], ['main: ci-ok'])).toBe(false);
  });
});

describe('givesUpLock: a lock holder nobody is fixing', () => {
  it('releases the repair lock when its agent stalls or it needs the maintainer, and keeps it while fixing or in review', () => {
    expect(givesUpLock('stalled')).toBe(true);
    expect(givesUpLock('needs-you')).toBe(true);
    expect(givesUpLock('fixing')).toBe(false);
    expect(givesUpLock('reviewing')).toBe(false);
    expect(givesUpLock('ready')).toBe(false);
  });
});

describe('mergeCheck: who a ready PR waits for', () => {
  const base = { enabled: true, state: 'ready', reviewedSha: 'a', headSha: 'a', headBranch: 'agent/7-x', ci: { ok: true, failing: [] },
    behind: false, conflict: false, labels: [] as string[], files: ['src/a.ts'], protect: ['deploy/**'], peNotes: 0, main: { failing: [] as string[], pending: false } };
  it('marks reasons only the maintainer can clear, so the PR gives up the repair lock', () => {
    expect(mergeCheck({ ...base, files: ['deploy/x.sh'] }).maintainer).toBe(true);
    expect(mergeCheck({ ...base, labels: ['mc:hold'] }).maintainer).toBe(true);
    expect(mergeCheck({ ...base, enabled: false }).maintainer).toBe(true);
  });
  it('keeps the lock while it waits for something that clears itself', () => {
    expect(mergeCheck({ ...base, behind: true }).maintainer).toBeFalsy();
    expect(mergeCheck({ ...base, main: { failing: [], pending: true } }).maintainer).toBeFalsy();
    expect(mergeCheck(base)).toEqual({ merge: true, why: 'every safeguard holds' });
  });
});

