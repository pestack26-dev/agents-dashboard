/**
 * Whether a saved process id still belongs to the process the orchestrator started. A pid alone isn't enough: once its
 * process has exited, the system gives the number to another program, so a finished agent looked "hung" hours later and
 * the stop signal went to whatever had its number.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

export interface Proc { command: string; /** When it started (ms), if known. */ started: number | null }

/** One line of `ps -o lstart= -o command=` in the C locale: "Thu Dec 31 07:53:03 2026 claude -p …". */
export function parsePs(line: string): Proc | null {
  const m = line.trim().match(/^\w{3}\s+(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\s\S]+)$/);
  if (!m) return null;
  const t = Date.parse(m[1]!);
  return { command: m[2]!, started: Number.isNaN(t) ? null : t };
}

/** A run's log name ends with the time it was started: `<tag>-<ms>.log`. */
export const launchedAt = (log: string): number | null => { const m = log.match(/-(\d{13})\.log$/); return m ? Number(m[1]) : null; };

/** Far more than a process needs to start, far less than it takes for its number to be used again. */
const START_SLACK_MS = 5 * 60_000;
/** Is this process the claude run that writes `log`? */
export function isRun(p: Proc, log: string): boolean {
  if (!/claude/i.test(p.command)) return false;
  const at = launchedAt(log);
  return p.started === null || at === null || Math.abs(p.started - at) <= START_SLACK_MS;
}
export const isOrchestrator = (p: Proc): boolean => /orchestrator\/index\.ts/.test(p.command);

/** The process with this pid: null when there is none, 'unknown' when this system can't say. */
export function lookUp(pid: number): Proc | null | 'unknown' {
  if (existsSync('/proc/self/cmdline')) {
    try { return { command: readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(), started: null }; } catch { return null; }
  }
  return psLookUp(pid);
}
/** Without /proc (macOS). Two -o options: there, everything after the first `=` in one would be a column title. */
export function psLookUp(pid: number): Proc | null | 'unknown' {
  try {
    const out = execFileSync('ps', ['-ww', '-o', 'lstart=', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return parsePs(out) ?? 'unknown';
  } catch (e) {
    return (e as { status?: number | null }).status === 1 ? null : 'unknown'; // ps exits 1 when no process has this pid
  }
}

/** Alive, and still the process `is` recognises. When the system can't say, a live pid counts, as a second agent on the same work is worse. */
export function aliveAs(pid: number | null, is: (p: Proc) => boolean, look = lookUp): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch { return false; }
  const p = look(pid);
  return p === 'unknown' || (p !== null && is(p));
}
