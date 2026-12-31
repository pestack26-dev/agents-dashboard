import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { aliveAs, isOrchestrator, isRun, launchedAt, lookUp, parsePs, psLookUp } from './proc';

const at = new Date(2026, 11, 31, 8, 35, 24).getTime();
const log = `/h/logs/APP-12-fix1-${at}.log`;
const ps = (time: string, command: string) => parsePs(`Thu Dec 31 ${time} 2026     ${command}\n`)!;

describe('a saved pid still belongs to the run that had it', () => {
  it('reads the start time and command from ps, and the launch time from the log name', () => {
    expect(ps('08:35:25', 'claude -p Fix it --output-format stream-json')).toEqual({ command: 'claude -p Fix it --output-format stream-json', started: at + 1000 });
    expect(parsePs('Fri Jan  1 00:00:00 2027 claude')?.started).toBe(new Date(2027, 0, 1).getTime());
    expect(parsePs('')).toBeNull();
    expect(launchedAt(log)).toBe(at);
    expect(launchedAt('/h/other.log')).toBeNull();
  });
  it('knows its own run', () => {
    expect(isRun(ps('08:35:25', 'claude -p Fix it'), log)).toBe(true);
    expect(isRun({ command: 'node /opt/claude -p x', started: null }, log)).toBe(true); // Linux: no start time
  });
  it('is not another program that got the pid later', () => {
    expect(isRun(ps('14:10:00', '/Applications/Safari.app/Contents/MacOS/Safari'), log)).toBe(false);
  });
  it('is not another Claude session that got the pid later', () => {
    expect(isRun(ps('14:10:00', 'claude'), log)).toBe(false);
  });
  it('tells an older orchestrator from another program', () => {
    expect(isOrchestrator({ command: 'node tsx orchestrator/index.ts --repo o/r', started: null })).toBe(true);
    expect(isOrchestrator({ command: 'claude -p x', started: null })).toBe(false);
  });
});

describe('aliveAs', () => {
  it('needs a live pid that is still the same process, and keeps a live one the system cannot describe', () => {
    expect(aliveAs(null, () => true)).toBe(false);
    expect(aliveAs(process.pid, () => true)).toBe(true);
    expect(aliveAs(process.pid, () => false)).toBe(false);
    expect(aliveAs(process.pid, () => false, () => 'unknown')).toBe(true);
    expect(aliveAs(process.pid, () => true, () => null)).toBe(false);
  });
  it('sees a real process and its end', async () => {
    const c = spawn('sleep', ['30']);
    const p = lookUp(c.pid!);
    expect(p !== null && p !== 'unknown' && p.command).toContain('sleep 30');
    const viaPs = psLookUp(c.pid!);
    expect(viaPs !== null && viaPs !== 'unknown' && viaPs.command).toContain('sleep 30');
    expect(Math.abs((viaPs as { started: number }).started - Date.now())).toBeLessThan(60_000);
    c.kill(); await new Promise((r) => c.on('exit', r));
    expect(aliveAs(c.pid!, () => true)).toBe(false);
    expect(psLookUp(c.pid!)).toBeNull();
  });
});
