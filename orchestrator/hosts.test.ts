import { describe, expect, it } from 'vitest';
import { DEFAULT_BUDGET, chargeLaunches, lostClaim, nextInterval, overBudget, ownStatusIssue, usageLimit, withEffort, withModel, setArg, authorArgs } from './plan';
import { isQueueLabel, isQueueName, issueRunSettings, queueLabel, runSettingLabels } from '../shared/agents';
import { isHuman, MC_MARK } from './context';
import { reviewComment } from './reviewers';
import { mergeStatuses, type OrchestratorStatus } from '../shared/agents';

describe('withModel', () => {
  it('adds the model to a run that has none', () => expect(withModel(['-x'], 'claude-opus-5-5')).toEqual(['-x', '--model', 'claude-opus-5-5']));
  it('keeps a model the repo config already sets', () => expect(withModel(['--model=claude-sonnet-5-5'], 'claude-opus-5-5')).toEqual(['--model=claude-sonnet-5-5']));
  it('adds nothing when no model is configured', () => expect(withModel(['-x'], undefined)).toEqual(['-x']));
});

describe('withEffort', () => {
  it('adds the effort level to a run that has none', () => expect(withEffort(['--permission-mode', 'acceptEdits'], 'high')).toEqual(['--permission-mode', 'acceptEdits', '--effort', 'high']));
  it('keeps an effort the repo config already sets', () => {
    expect(withEffort(['--effort', 'max'], 'high')).toEqual(['--effort', 'max']);
    expect(withEffort(['--effort=low'], 'high')).toEqual(['--effort=low']);
  });
  it('adds nothing when no effort is configured', () => expect(withEffort(['-x'], undefined)).toEqual(['-x']));
});

describe('lostClaim: several hosts start the same issue', () => {
  it("recognises a claim script's lost-claim messages", () => {
    expect(lostClaim('Issue #12 was claimed first by agents-ec2-pay-3-1. Pick another one')).toBe(true);
    expect(lostClaim('Issue #12 is already claimed by dev-mac-pay-3-17. Pick another one')).toBe(true);
  });
  it('treats every other start failure as a real failure', () => {
    expect(lostClaim('Issue #12 is assigned or in progress without an agent claim, so someone may be on it.')).toBe(false);
    expect(lostClaim('Issue #12 is blocked by #4.')).toBe(false);
  });
});

describe('a queue for one host (--queue)', () => {
  it('reads the shared label without a name, and a label of its own with one', () => {
    expect(queueLabel()).toBe('mc:queued');
    expect(queueLabel('dana')).toBe('mc:queued:dana');
    expect(['mc:queued', 'mc:queued:dana', 'mc:paused'].map(isQueueLabel)).toEqual([true, true, false]);
  });
  it('refuses a missing name, another option in its place, and names that do not fit a label', () => {
    expect(['dana', 'dana-mac-2'].every(isQueueName)).toBe(true);
    expect([undefined, '', '--host', 'Dana', 'a b', 'x'.repeat(31)].some(isQueueName)).toBe(false);
  });
});

describe('ownStatusIssue', () => {
  it("finds this host's heartbeat issue, and none for a new host", () => {
    const issues = [{ number: 92, host: 'dev-mac' }, { number: 120, host: 'agents-ec2' }, { number: 5, host: null }];
    expect(ownStatusIssue(issues, 'agents-ec2')).toBe(120);
    expect(ownStatusIssue(issues, 'dev-mac')).toBe(92);
    expect(ownStatusIssue(issues, 'new-box')).toBeNull();
  });
});

describe('mergeStatuses: the Mac and EC2 as one pool', () => {
  const now = Date.parse('2026-11-28T07:00:00Z');
  const st = (host: string, at: string, o: Partial<OrchestratorStatus> = {}): OrchestratorStatus => ({ host, at, intervalSeconds: 60, maxParallel: 3, agents: [], queue: [], log: [], ...o });
  const agent = (issue: number) => ({ issue, key: `ENG-${issue}`, name: 'a', state: 'working' as const, round: 0, pr: null, since: '2026-11-28T06:00:00Z' });

  it('passes a single host through unchanged', () => {
    const one = st('dev-mac', '2026-11-28T06:59:30Z');
    expect(mergeStatuses([one], now)).toBe(one);
    expect(mergeStatuses([], now)).toBeNull();
  });
  it('sums agents and online capacity, drops started issues from the queue, and merges the logs', () => {
    const mac = st('dev-mac', '2026-11-28T06:59:30Z', { agents: [agent(1), agent(2)], queue: [{ issue: 3, key: 'ENG-3', waitingOn: [] }, { issue: 9, key: 'ENG-9', waitingOn: [] }], log: [{ at: '2026-11-28T06:59:00Z', issue: 1, msg: 'started' }] });
    const ec2 = st('agents-ec2', '2026-11-28T06:59:50Z', { agents: [agent(3)], queue: [{ issue: 9, key: 'ENG-9', waitingOn: [] }], log: [{ at: '2026-11-28T06:59:40Z', issue: 3, msg: 'started' }] });
    const m = mergeStatuses([mac, ec2], now)!;
    expect(m.host).toBe('agents-ec2 + dev-mac');
    expect(m.maxParallel).toBe(6);
    expect(m.agents.map((a) => [a.issue, a.host])).toEqual([[3, 'agents-ec2'], [1, 'dev-mac'], [2, 'dev-mac']]);
    expect(m.queue.map((q) => q.issue)).toEqual([9]);
    expect(m.log.map((l) => l.host)).toEqual(['agents-ec2', 'dev-mac']);
    expect(m.hosts?.map((h) => [h.host, h.online])).toEqual([['agents-ec2', true], ['dev-mac', true]]);
  });
  it('counts only the capacity of hosts that are online', () => {
    const m = mergeStatuses([st('dev-mac', '2026-11-28T05:00:00Z'), st('agents-ec2', '2026-11-28T06:59:50Z')], now)!;
    expect(m.maxParallel).toBe(3);
    expect(m.host).toBe('agents-ec2');
    expect(m.hosts?.find((h) => h.host === 'dev-mac')?.online).toBe(false);
  });
});

describe("usageLimit: Claude's plan limit is a pause, not a verdict", () => {
  const now = Date.parse('2026-11-28T07:49:58Z');
  it('reads the reset time from the message', () => {
    expect(usageLimit("You've hit your 5-hour limit · resets 9am (UTC)", now)).toBe(Date.parse('2026-11-28T09:01:00Z'));
    expect(usageLimit("You've hit your weekly limit · resets 2:30pm (UTC)", now)).toBe(Date.parse('2026-11-28T14:31:00Z'));
  });
  it('rolls over to tomorrow when the reset hour has passed today', () => {
    expect(usageLimit("You've hit your 5-hour limit · resets 6am (UTC)", now)).toBe(Date.parse('2026-11-29T06:01:00Z'));
  });
  it('reads the reset from when the message was written, so a message read again after its reset means now', () => {
    // A 15:11 message ("resets 4:10pm") read again at 16:12 after a restart paused the host until 16:11 the next day.
    const at = Date.parse('2026-12-02T15:11:20Z');
    const later = Date.parse('2026-12-02T16:12:31Z');
    expect(usageLimit("You've hit your 5-hour limit · resets 4:10pm (UTC)", later, at)).toBe(later);
    expect(usageLimit("You've hit your 5-hour limit · resets 4:10pm (UTC)", at, at)).toBe(Date.parse('2026-12-02T16:11:00Z'));
    expect(usageLimit("You've hit your 5-hour limit · resets 9:10am (America/Denver)", later, at)).toBe(later);
  });
  it('reads a reset time in the time zone it names', () => {
    // Only "(UTC)" was read, so a limit that named another zone was tried again every 15 minutes until it reset.
    const night = Date.parse('2027-01-02T05:38:00Z'); // 10:38 PM on January 1 in Denver
    expect(usageLimit("You've hit your weekly limit · resets 6am (America/Denver)", night)).toBe(Date.parse('2027-01-02T13:01:00Z'));
    const morning = Date.parse('2027-01-02T13:30:00Z'); // 6:30 AM there, so the next 6 AM is tomorrow's
    expect(usageLimit("You've hit your weekly limit · resets 6am (America/Denver)", morning)).toBe(Date.parse('2027-01-03T13:01:00Z'));
    expect(usageLimit("You've hit your 5-hour limit · resets 1:30am (Asia/Kolkata)", now)).toBe(Date.parse('2026-11-28T20:01:00Z'));
  });
  it('uses the offset of the day of the reset when the clocks change before it', () => {
    const before = Date.parse('2026-03-08T04:00:00Z'); // New York springs forward at 07:00Z
    expect(usageLimit("You've hit your 5-hour limit · resets 6am (America/New_York)", before)).toBe(Date.parse('2026-03-08T10:01:00Z'));
  });
  it('reads a weekly reset that names its day', () => {
    const at = Date.parse('2026-12-31T20:00:00Z');
    expect(usageLimit("You've hit your weekly limit · resets Jan 5 at 6am (America/New_York)", at)).toBe(Date.parse('2027-01-05T11:01:00Z'));
    expect(usageLimit("You've hit your weekly limit · resets Jan 5, 6am (UTC)", at)).toBe(Date.parse('2027-01-05T06:01:00Z'));
    // Read again after that day has passed: now, not a year later.
    const later = Date.parse('2027-01-05T07:00:00Z');
    expect(usageLimit("You've hit your weekly limit · resets Jan 5, 6am (UTC)", later, at)).toBe(later);
  });
  it('waits 15 minutes when the message names no reset time it can read', () => {
    expect(usageLimit("You've hit your 5-hour limit", now)).toBe(now + 15 * 60_000);
    expect(usageLimit("You've hit your 5-hour limit · resets 1am", now)).toBe(now + 15 * 60_000);
    expect(usageLimit("You've hit your 5-hour limit · resets 1am (Mars/Olympus)", now)).toBe(now + 15 * 60_000);
  });
  it('ignores normal results, including long reviews that talk about rate limits', () => {
    expect(usageLimit('```json\n{"verdict":"pass","blocking":[]}\n```', now)).toBeNull();
    expect(usageLimit(`The retry limiter caps attempts; you have reached your limit of 3 retries. ${'x'.repeat(400)}`, now)).toBeNull();
    expect(usageLimit(null, now)).toBeNull();
  });
});

describe('loop railguard', () => {
  const b = DEFAULT_BUDGET;
  const now = 10_000_000;
  it('stops an issue that has used up its runs', () => {
    expect(overBudget({ runs: 30 }, 'author', 1, null, [], b, now)?.scope).toBe('issue');
    expect(overBudget({ runs: 29 }, 'author', 1, null, [], b, now)).toBeNull();
    expect(overBudget({ runs: 28 }, 'review', 3, 'abc1234', [], b, now)?.scope).toBe('issue');
  });
  it('stops a third review of the same commit', () => {
    expect(overBudget({ runs: 5, reviewRounds: { abc1234: 2 } }, 'review', 3, 'abc1234', [], b, now)?.why).toMatch(/abc1234/);
    expect(overBudget({ runs: 5, reviewRounds: { abc1234: 2 } }, 'review', 3, 'def5678', [], b, now)).toBeNull();
    expect(overBudget({ runs: 5, reviewRounds: { abc1234: 2 } }, 'author', 1, 'abc1234', [], b, now)).toBeNull();
  });
  it('pauses a host that starts too many runs in an hour', () => {
    const recent = Array.from({ length: 60 }, (_, i) => now - 3_000_000 + i);
    const over = overBudget(null, 'author', 1, null, recent, b, now);
    expect(over?.scope).toBe('host');
    expect(over?.until).toBe(now - 3_000_000 + 3_600_000);
    expect(overBudget(null, 'author', 1, null, recent.map((t) => t - 1_000_000), b, now)).toBeNull();
  });
  it("charges the host's hourly budget only for runs that started, so lost claims don't pause an idle host", () => {
    // 60 tries to start issues another host already holds: none started a Claude run, so none is charged.
    let recent: number[] = [];
    for (let i = 0; i < 60; i++) expect(overBudget(null, 'other', 1, null, recent, b, now + i)).toBeNull();
    expect(recent).toHaveLength(0);
    // A run that did start is charged, and entries older than an hour drop out.
    recent = chargeLaunches([now - 4_000_000, now - 10], 3, now);
    expect(recent).toEqual([now - 10, now, now, now]);
    recent = chargeLaunches(Array.from({ length: 59 }, () => now - 5), 1, now);
    expect(overBudget(null, 'other', 1, null, recent, b, now)?.scope).toBe('host');
  });
  it("never reads the orchestrator's review verdicts as the maintainer's replies", () => {
    const v = reviewComment('code', 'abcdef1234', { verdict: 'fail', findings: [{ title: 't', detail: 'd' }] }, 1);
    expect(v).toContain(MC_MARK);
    expect(isHuman({ body: v })).toBe(false);
    expect(isHuman({ body: '### Code review: FAIL\n\nstuff\n\n<sub>Posted by the Mission Control orchestrator.</sub>' })).toBe(false);
    expect(isHuman({ body: 'Please use the shared limiter here.' })).toBe(true);
  });
});

describe('nextInterval: checks slow down while nothing changes', () => {
  it('doubles up to the maximum while idle', () => {
    expect(nextInterval(60, false, 60, 300)).toBe(120);
    expect(nextInterval(120, false, 60, 300)).toBe(240);
    expect(nextInterval(240, false, 60, 300)).toBe(300);
    expect(nextInterval(300, false, 60, 300)).toBe(300);
  });
  it('goes straight back to the base interval after a change', () => expect(nextInterval(300, true, 60, 300)).toBe(60));
  it('never slows down when the maximum is the base', () => expect(nextInterval(60, false, 60, 60)).toBe(60));
});

describe('per-issue model and effort', () => {
  it('reads mc:model:* and mc:effort:* labels', () => expect(issueRunSettings(['type:feature', 'mc:model:claude-sonnet-5-5', 'mc:effort:max'])).toEqual({ model: 'claude-sonnet-5-5', effort: 'max' }));
  it('ignores an unknown effort and a malformed model', () => expect(issueRunSettings(['mc:effort:huge', 'mc:model:rm -rf /'])).toEqual({}));
  it('accepts a 1M-context model id', () => expect(issueRunSettings(['mc:model:claude-opus-5-5[1m]']).model).toBe('claude-opus-5-5[1m]'));
  it('makes labels only for valid choices', () => expect(runSettingLabels({ model: 'claude-opus-5-5', effort: 'nope' })).toEqual(['mc:model:claude-opus-5-5']));
  it('replaces a flag the repo arguments already set', () => expect(setArg(['-x', '--model', 'a', '--effort=high'], '--model', 'b')).toEqual(['-x', '--effort=high', '--model', 'b']));
  it("lets the issue's settings beat the repo's", () => expect(authorArgs(['--effort', 'medium', '--model', 'claude-opus-5-5'], { model: 'claude-haiku-5-5', effort: 'max' })).toEqual(['--effort', 'max', '--model', 'claude-haiku-5-5']));
  it("keeps the repo's settings when the issue has none", () => expect(authorArgs(['--effort', 'medium'], {})).toEqual(['--effort', 'medium']));
});
