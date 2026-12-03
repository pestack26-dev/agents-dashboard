import { useEffect, useRef, useState } from 'react';
import { useMC } from '../store';
import { AgentSection } from './Agents';
import { INK, INK2, PRIO_COLORS, colorOf, fmt } from '../theme';

const ago = (ms: number) => { const m = Math.round((Date.now() - ms) / 60_000); return m < 1 ? 'now' : m < 60 ? m + 'm' : Math.round(m / 60) + 'h'; };

const agoLong = (ms: number) => { const h = (Date.now() - ms) / 3_600_000; return h < 24 ? ago(ms) : Math.round(h / 24) + 'd'; };

const reduceMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const OUT_MS = 130;

/**
 * Cross-fades between issues (and the empty view): the old content fades out, the new one fades and
 * slides in, and the pane scrolls smoothly to the top of the Inspector when an issue is picked.
 */
export function Inspector() {
  const selected = useMC((s) => s.selected);
  const [shown, setShown] = useState(selected);
  const [phase, setPhase] = useState<'in' | 'out'>('in');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected === shown) return;
    if (reduceMotion) { setShown(selected); return; }
    setPhase('out');
    const t = setTimeout(() => { setShown(selected); setPhase('in'); }, OUT_MS);
    return () => clearTimeout(t);
  }, [selected, shown]);
  useEffect(() => {
    const el = box.current, pane = el?.closest('aside');
    if (!el || !pane || !shown) return;
    const top = el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 8;
    if (Math.abs(pane.scrollTop - top) > 4) pane.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [shown]);
  return <div ref={box} key={shown ?? '-'} className={`insp ${phase}`}><InspectorBody id={shown} /></div>;
}

function InspectorBody({ id }: { id: string | null }) {
  const s = useMC();
  const g = s.graph!;
  const n = id ? g.nodes.find((x) => x.id === id) : null;
  const sc = (id: string) => colorOf(g.config.statuses.find((x) => x.id === id)?.color ?? 'backlog');
  const noun = g.config.itemNoun;
  const ghBase = g.config.repo.includes('/') && s.source === 'github' ? `https://github.com/${g.config.repo}` : null;

  if (!n) {
    // When GitHub gives no merge time (demo data), days in status is the best clue to when it merged.
    const mergedTime = (x: typeof g.nodes[number]) => (x.prMergedAt ? Date.parse(x.prMergedAt) : Date.now() - x.age * 86_400_000);
    const merged = g.nodes.filter((x) => x.pr && x.prMerged).map((x) => ({ x, t: mergedTime(x) })).sort((a, b) => b.t - a.t).slice(0, 10);
    // PRs waiting in GitHub's merge queue take the place of Live activity; with an empty queue the feed is back.
    const queued = g.nodes.filter((x) => x.pr && x.prQueue != null && !x.prMerged).sort((a, b) => a.prQueue! - b.prQueue!);
    return (
      <>
        <div className="empty">
          <div className="eyebrow">Inspector</div>
          <h3 style={{ marginTop: 8, fontSize: 17 }}>Click any node to read its {noun === 'Feature' ? 'spec' : 'details'}</h3>
          <p className="note" style={{ marginTop: 6 }}>Drag empty space to rotate, drag a node to move it, scroll or pinch to zoom. Switch “Group by” to fly to a new perspective (number keys). Press / to search, [ and ] to collapse the side panels.</p>
        </div>
        {queued.length ? (
          <section>
            <div className="eyebrow">Merge queue · {queued.length} PR{queued.length === 1 ? '' : 's'}</div>
            <ul className="feed" style={{ marginTop: 6 }}>
              {queued.map((x, i) => <li key={x.id}><i className="sw" style={{ background: sc(x.status) }} /><button onClick={() => s.select(x.id)} title={`PR #${x.pr} · ${x.id}`}><span className="mono">#{x.pr}</span> {x.title}</button><time title="Place in the merge queue">{i === 0 ? 'next' : '#' + (i + 1)}</time></li>)}
            </ul>
          </section>
        ) : (
          <section>
            <div className="eyebrow">Live activity</div>
            <ul className="feed" style={{ marginTop: 6 }}>
              {s.feed.slice(0, 7).map((f, i) => <li key={i}><i className="sw" style={{ background: sc(f.status) }} /><button onClick={() => s.select(f.id)}>{f.msg}</button><time>{ago(f.at)}</time></li>)}
              {!s.feed.length && <li className="note">No activity yet.</li>}
            </ul>
          </section>
        )}
        <section>
          <div className="eyebrow">Recently merged PRs</div>
          <ul className="feed" style={{ marginTop: 6 }}>
            {merged.map(({ x, t }) => <li key={x.id}><i className="sw" style={{ background: sc(x.status) }} /><button onClick={() => s.select(x.id)} title={`PR #${x.pr} · ${x.id}`}><span className="mono">#{x.pr}</span> {x.title}</button><time>{agoLong(t)}</time></li>)}
            {!merged.length && <li className="note">No merged PRs yet.</li>}
          </ul>
        </section>
      </>
    );
  }

  const status = g.config.statuses.find((x) => x.id === n.status)!;
  // Pull requests open on GitHub, in a new tab (Mission Control doesn't show PR details itself).
  const prUrl = n.pr && ghBase ? `${ghBase}/pull/${n.pr}` : null;
  const neighbours = g.links.filter((l) => l.source === n.id || l.target === n.id).map((l) => (l.source === n.id ? l.target : l.source));
  const prio = g.config.priority ? n.dim[g.config.priority] : null;
  const prioIdx = g.config.dimensions.find((d) => d.id === g.config.priority)?.order?.indexOf(prio ?? '') ?? -1;
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="eyebrow">{noun} · {n.dim[g.config.primary]}</div>
        <button className="close" onClick={() => s.select(null)}>Close</button>
      </div>
      <div className="det" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="idline">
          <span className="pill mono" style={{ color: INK }}>{n.id}</span>
          <span className="pill solid" style={{ background: colorOf(status.color) }}>{status.label}</span>
          {prio && prio !== 'none' && <span className="pill" style={{ color: PRIO_COLORS[prioIdx] ?? INK2 }}>{prio}</span>}
          {n.milestone && <span className="pill" style={{ color: INK2 }}>{n.milestone.split(' ·')[0]}</span>}
        </div>
        <h2>{n.title}</h2>
        <div className="spec">{n.text}</div>
        <div className="minis">
          <div className="mini"><b>{n.loc ? fmt(n.loc) : '—'}</b><i>Lines of code</i></div>
          <div className="mini"><b className={n.fail ? 'down' : ''}>{n.tests ? `${n.tests - n.fail}/${n.tests}` : '—'}</b><i>Tests passing</i></div>
          <div className="mini"><b className={n.age > 45 ? 'down' : n.age > 30 ? 'amb' : ''}>{n.age}d</b><i>In this state</i></div>
        </div>
        <dl className="meta">
          <dt>Issue</dt><dd>#{n.issue} · {g.config.repo}</dd>
          <dt>Pull request</dt><dd>{n.pr ? <>{prUrl ? <a className="linkish" href={prUrl} target="_blank" rel="noreferrer" title="Open the pull request on GitHub">#{n.pr} ↗</a> : `#${n.pr}`}{n.stage === 'merged' ? ' · merged' : n.prDraft ? ' · draft' : ' · open'}</> : 'none yet'}</dd>
          <dt>Assignee</dt><dd>{n.who ? '@' + n.who : 'unassigned'}</dd>
          <dt>Comments</dt><dd>{n.comments}</dd>
          <dt>Labels</dt><dd>{(() => { const ls = n.labels.filter((l) => !/^(agent-state|review|mc):/.test(l)); return ls.length ? ls.join(' · ') : 'none'; })()}</dd>
        </dl>
        {!!neighbours.length && (
          <section>
            <div className="eyebrow">Connected {noun.toLowerCase()}s</div>
            <div className="links" style={{ marginTop: 6 }}>
              {neighbours.map((id) => { const m = g.nodes.find((x) => x.id === id)!; return <button key={id} title={m.title} style={{ borderLeft: `3px solid ${sc(m.status)}` }} onClick={() => s.select(id)}>{id}</button>; })}
            </div>
          </section>
        )}
        <AgentSection n={n} />
        <div className="ghbtn">
          {n.pr && prUrl ? <a className="btn primary" href={prUrl} target="_blank" rel="noreferrer">View PR #{n.pr} on GitHub ↗</a> : null}
          {ghBase ? <a className="btn" href={n.url ?? `${ghBase}/issues/${n.issue}`} target="_blank" rel="noreferrer">Open issue on GitHub ↗</a>
            : <button disabled title="No GitHub link for this issue">Open issue on GitHub</button>}
        </div>
      </div>
    </>
  );
}
