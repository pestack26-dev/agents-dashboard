import { useEffect, useState } from 'react';
import { AGENT_STATES, EFFORTS, MODELS, REVIEW_KINDS, issueRunSettings, type ReviewKind, type ThreadEntry, type Verdict } from '../../shared/agents';
import type { GraphNode } from '../../shared/types';
import { api, type DispatchResult, type Readiness } from '../api';
import { focusNode } from '../graph/Scene';
import { getReadiness } from '../readiness';
import { HEROES, heroFor, heroKey } from '../graph/heroes';
import { useMC } from '../store';

const KIND_LABEL: Record<ReviewKind, string> = { spec: 'Spec', ui: 'UI', code: 'Code' };
const ago = (iso: string) => { const m = Math.round((Date.now() - Date.parse(iso)) / 60_000); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };

/** Can this node be picked for an agent at all (before asking GitHub about blockers)? */
export const pickable = (n: GraphNode) => n.stage === 'backlog' && !n.agent.queued && !n.agent.name && !n.who;

/** Three small lights: one per fresh reviewer. */
export function ReviewPips({ reviews, big }: { reviews: Partial<Record<ReviewKind, Verdict>>; big?: boolean }) {
  return (
    <span className={`pips${big ? ' big' : ''}`} role="img" aria-label={REVIEW_KINDS.map((k) => `${KIND_LABEL[k]} review ${reviews[k] ?? 'not run'}`).join(', ')}>
      {REVIEW_KINDS.map((k) => <i key={k} className={`pip ${reviews[k] ?? 'none'}`} title={`${KIND_LABEL[k]} review: ${reviews[k] ?? 'not run yet'}`}>{big && KIND_LABEL[k]}</i>)}
    </span>
  );
}

/** Inspector section: Send to Claude, or the agent's state and reviews once one has the issue. */
export function AgentSection({ n }: { n: GraphNode }) {
  const look = useMC((s) => s.agentLook);
  const g = useMC((s) => s.graph)!;
  const repo = useMC((s) => s.repo)!;
  const picked = useMC((s) => s.picked);
  const togglePick = useMC((s) => s.togglePick);
  const orch = useMC((s) => s.orch);
  const [ready, setReady] = useState<Readiness | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<DispatchResult | null>(null);
  const can = pickable(n);

  useEffect(() => {
    setReady(null); setErr(null); setConfirm(false); setNote(''); setModel(''); setEffort(''); setSent(null);
    if (!can) return;
    let live = true;
    getReadiness(repo, n.issue, true).then((r) => live && setReady(r)).catch((e) => live && setErr((e as Error).message));
    return () => { live = false; };
  }, [repo, n.issue, can]);

  if (!g.config.agents?.dispatch) return null;
  const run = orch?.status?.agents.find((a) => a.issue === n.issue);
  const queued = orch?.status?.queue.find((q) => q.issue === n.issue);

  if (n.agent.name || n.agent.state) {
    const st = n.agent.state;
    return (
      <section className={`agentbox${st && AGENT_STATES[st].attention ? ' attn' : ''}`}>
        <div className="eyebrow">Claude agent {run && <span>round {run.round}</span>}</div>
        <div className="agentline">
          <span className="agent-dot" data-state={st ?? 'working'} />
          <b>{n.agent.name ?? 'agent'}</b>{look === 'heroes' && <span className="hero-tag" title={HEROES[heroFor(heroKey(n))].power}>{HEROES[heroFor(heroKey(n))].name}</span>}
          <span>{st ? AGENT_STATES[st].label : 'Working'}</span>
          {run && <time>{ago(run.since)}</time>}
        </div>
        {run?.note && <p className="note">{run.note}</p>}
        <RunSettingsLine labels={n.labels} />
        <div className="agentline"><span className="note">Fresh reviewers</span><ReviewPips reviews={n.agent.reviews} big /></div>
        <AgentThread repo={repo} issue={n.issue} />
      </section>
    );
  }
  if (n.agent.queued || sent?.queued) {
    return (
      <section className="agentbox">
        <div className="eyebrow">Claude agent</div>
        <div className="agentline"><span className="agent-dot" data-state="queued" /><b>Queued</b>
          <span>{queued?.waitingOn.length ? `waiting on ${queued.waitingOn.map((x) => '#' + x).join(', ')}` : sent?.reason ?? 'starts when a slot is free'}</span></div>
        <RunSettingsLine labels={n.labels} />
        {!orch?.online && <p className="note amb">No orchestrator is running, so nothing will start yet.</p>}
      </section>
    );
  }
  if (!can) return null;

  const blocked = ready?.openBlockers ?? [];
  const ok = ready?.check.ok ?? false;
  if (blocked.length) {
    // Dependencies first: no Send button until every blocker is done.
    const byIssue = new Map(g.nodes.map((x) => [x.issue, x]));
    return (
      <section className="agentbox blockedbox">
        <div className="eyebrow">Claude agent</div>
        <div className="agentline"><span className="lock" aria-hidden>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg></span>
          <b>Blocked</b><span>until {blocked.length === 1 ? 'this dependency is' : `these ${blocked.length} dependencies are`} done</span></div>
        <ul className="dep-list">
          {blocked.map((b) => {
            const m = byIssue.get(b.number);
            const st = m && g.config.statuses.find((x) => x.id === m.status);
            return (
              <li key={b.number}>
                <button onClick={() => { if (m) { useMC.getState().select(m.id); focusNode(m.id); } }} disabled={!m} title={m ? `Go to ${m.id}` : undefined}>
                  <span className="mono">{m?.id ?? "#" + b.number}</span> {m?.title ?? b.title}
                </button>
                <span className="note">{st?.label ?? 'open'}</span>
              </li>
            );
          })}
        </ul>
        <p className="note">Send to Claude appears here once they're closed. Send them first, or check the Recommended list.</p>
      </section>
    );
  }
  const inBatch = picked.includes(n.id);
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      const { results } = await api.dispatch(repo, [n.issue], note, { model: model || undefined, effort: effort || undefined });
      setSent(results[0]); setConfirm(false);
      if (!results[0].queued) setErr(results[0].reason);
      else useMC.getState().markSent([n.id]);
      void useMC.getState().loadRepo(repo, { refresh: true });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <section className="agentbox send">
      <div className="eyebrow">Claude agent</div>
      <p className={`ready-line${!ready ? '' : !ok ? ' down' : blocked.length ? ' amb' : ' up'}`}>
        {err ?? (!ready ? 'Checking dependencies…' : ready.check.reason)}
      </p>
      {!!blocked.length && <ul className="blockers">{blocked.map((b) => <li key={b.number}><span className="mono">#{b.number}</span> {b.title}</li>)}</ul>}
      {confirm ? (
        <div className="confirm">
          <label className="note" htmlFor="mc-note">Note for the agent (optional)</label>
          <textarea id="mc-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything it should know, such as scope or a screen to start with" />
          <RunPicker model={model} effort={effort} setModel={setModel} setEffort={setEffort} repoModel={g.config.agents?.model} repoEffort={g.config.agents?.effort} />
          <div className="ghbtn">
            <button onClick={() => setConfirm(false)} disabled={busy}>Cancel</button>
            <button className="primary claude" onClick={send} disabled={busy}>{busy ? 'Sending…' : blocked.length ? 'Queue for Claude' : 'Send to Claude'}</button>
          </div>
        </div>
      ) : (
        <div className="ghbtn">
          <button className="primary claude" disabled={!ok} onClick={() => setConfirm(true)}><Spark /> Send to Claude</button>
          <button aria-pressed={inBatch} disabled={!ok} onClick={() => togglePick(n.id)} title="Or shift-click nodes in the graph">{inBatch ? 'In batch ✓' : 'Add to batch'}</button>
        </div>
      )}
    </section>
  );
}

/** Model and effort for this issue's agents; "Repo default" leaves the repo's agents.model / agents.effort in charge. */
function RunPicker(p: { model: string; effort: string; setModel: (v: string) => void; setEffort: (v: string) => void; repoModel?: string; repoEffort?: string }) {
  return (
    <div className="run-picker">
      <label className="note">Model
        <select value={p.model} onChange={(e) => p.setModel(e.target.value)}>
          <option value="">Repo default ({p.repoModel ?? 'Claude Code default'})</option>
          {MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      <label className="note">Effort
        <select value={p.effort} onChange={(e) => p.setEffort(e.target.value)}>
          <option value="">Repo default ({p.repoEffort ?? 'high'})</option>
          {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
      </label>
    </div>
  );
}

/** The issue's own model and effort (mc:model:*, mc:effort:* labels), when it has any. */
function RunSettingsLine({ labels }: { labels: string[] }) {
  const o = issueRunSettings(labels);
  if (!o.model && !o.effort) return null;
  return <p className="note">This issue runs on {[o.model, o.effort && `${o.effort} effort`].filter(Boolean).join(', ')} (its own setting, not the repo's).</p>;
}

/** Bottom dock that appears once nodes are picked: send them all in one go. */
export function DispatchDock() {
  const g = useMC((s) => s.graph);
  const repo = useMC((s) => s.repo);
  const picked = useMC((s) => s.picked);
  const orch = useMC((s) => s.orch);
  const set = useMC((s) => s.set);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<DispatchResult[] | null>(null);
  useEffect(() => { if (picked.length) setOut(null); }, [picked.length]);
  if (!g?.config.agents?.dispatch || !repo) return null;
  if (!picked.length && !out) return null;
  const nodes = picked.map((id) => g.nodes.find((n) => n.id === id)).filter(Boolean) as GraphNode[];
  const max = orch?.status?.maxParallel ?? g.config.agents.maxParallel ?? 3;
  const busyN = orch?.status?.agents.filter((a) => a.state !== 'ready').length ?? 0;
  const free = Math.max(0, max - busyN);
  const send = async () => {
    setBusy(true);
    try {
      const { results } = await api.dispatch(repo, nodes.map((n) => n.issue), note);
      setOut(results); set({ picked: [] }); setNote('');
      const ok = new Set(results.filter((r) => r.queued).map((r) => r.issue));
      useMC.getState().markSent(nodes.filter((n) => ok.has(n.issue)).map((n) => n.id));
      void useMC.getState().loadRepo(repo, { refresh: true });
    } catch (e) { setOut([{ issue: 0, queued: false, reason: (e as Error).message }]); } finally { setBusy(false); }
  };
  if (out) {
    const ok = out.filter((r) => r.queued).length;
    return (
      <div className="dock" role="status">
        <div className="dock-row"><b>{ok} queued for Claude</b>{ok < out.length && <span className="amb">{out.length - ok} skipped</span>}<button className="close" onClick={() => setOut(null)}>Done</button></div>
        {out.filter((r) => !r.queued).map((r) => <p key={r.issue} className="note">{r.issue ? `#${r.issue}: ` : ''}{r.reason}</p>)}
      </div>
    );
  }
  return (
    <div className="dock" aria-label="Dispatch batch">
      <div className="dock-row">
        <div className="slots" title={`${busyN} of ${max} agent slots busy`}>
          {Array.from({ length: max }, (_, i) => <i key={i} className={i < busyN ? 'on' : ''} />)}
          <span>{orch?.online ? `${free} free` : 'orchestrator offline'}</span>
        </div>
        <div className="chips">
          {nodes.map((n) => <button key={n.id} className="chip" onClick={() => useMC.getState().togglePick(n.id)} title={`Remove ${n.id}`}>{n.id}<span aria-hidden>×</span></button>)}
        </div>
      </div>
      <div className="dock-row">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the agents (optional)" aria-label="Note for the agents" />
        <button className="close" onClick={() => set({ picked: [] })}>Clear</button>
        <button className="primary claude" onClick={send} disabled={busy}><Spark /> {busy ? 'Sending…' : `Send ${nodes.length} to Claude`}</button>
      </div>
      {nodes.length > free && orch?.online && <p className="note">{free} start now. The rest wait in the queue, and anything blocked waits for its dependencies.</p>}
    </div>
  );
}

/**
 * Restart one host's orchestrator: a "restart" comment on its heartbeat issue. The host exits, its supervisor updates
 * it to the latest orchestrator and starts it again; running agents carry on. Asks once before sending.
 */
function RestartHost({ host, issue }: { host: string; issue: number }) {
  const repo = useMC((s) => s.repo)!;
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy' | 'sent'>('idle');
  const [err, setErr] = useState<string | null>(null);
  const send = async () => {
    setStep('busy'); setErr(null);
    try { await api.reply(repo, issue, 'restart'); setStep('sent'); } catch (e) { setErr((e as Error).message); setStep('idle'); }
  };
  if (step === 'sent') return <span className="restart-host">Restart sent; back within a minute or two</span>;
  return (
    <span className="restart-host">
      {step === 'confirm'
        ? <><button className="mini-toggle" onClick={send}>Restart {host} now</button> <button className="mini-toggle" onClick={() => setStep('idle')}>Cancel</button></>
        : <button className="mini-toggle" disabled={step === 'busy'} onClick={() => setStep('confirm')} title={`Restart the orchestrator on ${host} with the latest code. Running agents carry on.`}>Restart</button>}
      {err && <span className="restart-err"> {err}</span>}
    </span>
  );
}

/** Left-pane card: are the orchestrators (one per agent host) alive, and what are the agents doing? */
export function OrchestratorCard() {
  const look = useMC((s) => s.agentLook);
  const g = useMC((s) => s.graph);
  const orch = useMC((s) => s.orch);
  const sent = useMC((s) => s.sent);
  const select = useMC((s) => s.select);
  if (!g?.config.agents?.dispatch) return null;
  const st = orch?.status;
  const byIssue = new Map(g.nodes.map((n) => [n.issue, n]));
  const attn = st?.agents.filter((a) => AGENT_STATES[a.state]?.attention) ?? [];
  // Sent from here but not in the orchestrator's last heartbeat yet: it picks requests up on its next check.
  const known = new Set([...(st?.agents.map((a) => a.issue) ?? []), ...(st?.queue.map((q) => q.issue) ?? [])]);
  const pending = g.nodes.filter((n) => (n.agent.queued || sent[n.id]) && !n.agent.name && !known.has(n.issue) && n.stage !== 'merged');
  return (
    <section className="orch">
      <div className="eyebrow">Orchestrator <span className={orch?.online ? 'up' : 'down'}>{orch?.online ? `online · ${st!.host}` : st ? `offline since ${ago(st.at)}` : 'not started'}</span></div>
      {!st && !!pending.length && <ul className="feed orch-list">{pending.map((n) => <PendingRow key={n.id} n={n} />)}</ul>}
      {!st ? <p className="note" style={{ marginTop: 6 }}>Start it on a machine with a checkout of this repo to run agents: <span className="mono">npm run orchestrator -- --repo {g.config.repo}</span> (docs/AGENTS.md).</p> : (
        <>
          <div className="orch-kpis">
            <div><b>{st.agents.length}<small>/{st.maxParallel}</small></b><i>agents</i></div>
            <div><b>{st.queue.length + pending.length}</b><i>queued</i></div>
            <div><b className={attn.length ? 'amb' : ''}>{attn.length}</b><i>need you</i></div>
            <div><b>{ago(st.at)}</b><i>last check</i></div>
          </div>
          {(() => {
            // One row per host; a lone host only gets a row when it can be restarted from here.
            const hosts = st.hosts ?? (st.restartable && st.issue ? [{ host: st.host, at: st.at, online: !!orch?.online, agents: st.agents.length, maxParallel: st.maxParallel, issue: st.issue, restartable: true }] : []);
            return !!hosts.length && <ul className="feed orch-hosts">{hosts.map((h) => (
              <li key={h.host}><span className="agent-dot" data-state={h.online ? 'working' : 'stalled'} /><span className="mono">{h.host}</span> {h.online ? `${h.agents}/${h.maxParallel} agents` : `offline since ${ago(h.at)}`}
                {h.restartable && h.issue && <RestartHost host={h.host} issue={h.issue} />}</li>
            ))}</ul>;
          })()}
          <ul className="feed orch-list">
            {st.agents.map((a) => {
              const n = byIssue.get(a.issue);
              return (
                <li key={a.issue} title={look === 'heroes' ? `${a.name}: ${HEROES[heroFor(a.name)].name}` : a.name}><span className="agent-dot" data-state={a.state} />
                  <button onClick={() => n && select(n.id)}><span className="mono">{a.key}</span> {AGENT_STATES[a.state]?.label ?? a.state}{a.round > 0 ? ` · round ${a.round}` : ''}{a.host && st.hosts && st.hosts.length > 1 ? ` · ${a.host}` : ''}</button>
                  {n && <ReviewPips reviews={n.agent.reviews} />}</li>
              );
            })}
            {st.queue.map((q) => { const n = byIssue.get(q.issue); return <li key={'q' + q.issue}><span className="agent-dot" data-state="queued" /><button onClick={() => n && select(n.id)}><span className="mono">{q.key}</span> {q.waitingOn.length ? `waits on ${q.waitingOn.map((x) => '#' + x).join(', ')}` : 'queued'}</button></li>; })}
            {pending.map((n) => <PendingRow key={n.id} n={n} />)}
            {!st.agents.length && !st.queue.length && !pending.length && <li className="note">No agents running. Send issues from the Inspector, or shift-click nodes.</li>}
          </ul>
          {!!st.log.length && <details className="orch-log"><summary>Recent orchestrator activity</summary><ul>{st.log.slice(0, 12).map((l, i) => <li key={i}><time>{ago(l.at)}</time> {l.host && st.hosts && st.hosts.length > 1 ? <span className="mono">{l.host} </span> : null}{l.issue ? <span className="mono">#{l.issue} </span> : null}{l.msg}</li>)}</ul></details>}
        </>
      )}
    </section>
  );
}

function PendingRow({ n }: { n: GraphNode }) {
  const select = useMC((s) => s.select);
  return (
    <li className="pending"><span className="agent-dot" data-state="queued" />
      <button onClick={() => { select(n.id); focusNode(n.id); }}><span className="mono">{n.id}</span> sent · waiting for the orchestrator's next check</button></li>
  );
}

function Spark() {
  return <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M6 0.5 7.2 4.8 11.5 6 7.2 7.2 6 11.5 4.8 7.2 0.5 6 4.8 4.8Z" fill="currentColor" /></svg>;
}

const ENTRY_LABEL: Record<ThreadEntry['kind'], string> = { log: 'Worklog', question: 'Question', reply: 'Reply', orchestrator: 'Orchestrator', owner: 'You' };

/** The agent's question (with a reply box) and its worklog, read from the issue's comments. */
function AgentThread({ repo, issue }: { repo: string; issue: number }) {
  const [t, setT] = useState<{ question: ThreadEntry | null; entries: ThreadEntry[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => api.agent(repo, issue).then((r) => { if (live) { setT(r); setErr(null); } }).catch((e) => live && setErr((e as Error).message));
    setT(null); setSent(false); setAnswer(''); setOpen(false); void load();
    const timer = setInterval(load, 30_000);
    return () => { live = false; clearInterval(timer); };
  }, [repo, issue]);
  const reply = async () => {
    setBusy(true); setErr(null);
    try {
      await api.reply(repo, issue, answer.trim());
      setSent(true); setAnswer('');
      setT(await api.agent(repo, issue));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  if (!t) return err ? <p className="note down">{err}</p> : null;
  const log = t.entries.filter((e) => e !== t.question);
  return (
    <div className="agent-thread">
      {t.question && (
        <div className="agent-q" role="group" aria-label="Question from the agent">
          <div className="eyebrow">Question from the agent <time>{ago(t.question.at)}</time></div>
          <p className="q-body">{t.question.body}</p>
          <label className="note" htmlFor={`mc-answer-${issue}`}>Your answer (posted on the issue; the agent resumes with it)</label>
          <textarea id={`mc-answer-${issue}`} rows={3} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Answer each numbered question" />
          <div className="ghbtn">
            <button className="claude" disabled={busy || !answer.trim()} onClick={reply}>{busy ? 'Sending…' : 'Send answer'}</button>
          </div>
        </div>
      )}
      {sent && <p className="note up">Answer posted. The agent resumes within a minute.</p>}
      {err && <p className="note down">{err}</p>}
      {!!log.length && (
        <div className="agent-log">
          <button className="linkish" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'} worklog ({log.length})</button>
          {open && <ol>{log.slice().reverse().map((e, i) => (
            <li key={i} data-kind={e.kind}><span className="eyebrow">{ENTRY_LABEL[e.kind]} · {ago(e.at)}</span><p>{e.body}</p></li>
          ))}</ol>}
        </div>
      )}
      {!t.question && !log.length && <p className="note">No worklog on the issue yet.</p>}
    </div>
  );
}
