import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, FileUp, LoaderCircle, Sparkles, Save, RefreshCw, X } from 'lucide-react';
import { ago } from './list';
import type { Entry } from './log';
import './style.css';

const KIND = { save: Save, upload: FileUp, ai: Sparkles, source: RefreshCw } as const;
const STATE = { working: 'In progress', done: 'Done', failed: 'Failed' } as const;

function Row({ entry, now, named }: { entry: Entry; now: number; named: boolean }) {
  const Kind = KIND[entry.kind];
  return (
    <li className="entry" data-state={entry.state}>
      <span className="mark" aria-hidden>
        {entry.state === 'working' ? <LoaderCircle size={18} className="spin" /> : entry.state === 'failed' ? <CircleAlert size={18} /> : <CircleCheck size={18} />}
      </span>
      <div className="what">
        <span className="title">
          <Kind size={14} aria-hidden /> {entry.title}
        </span>
        <span className="detail">
          <b>{STATE[entry.state]}</b>
          {entry.detail ? ` — ${entry.detail}` : ''}
        </span>
        <small>
          {named && `${entry.spaceName} · `}
          {entry.state === 'working' ? (entry.at ? `since ${ago(entry.at, now)}` : 'now') : ago(entry.at, now)}
        </small>
      </div>
    </li>
  );
}

/** What is going on, then what happened lately, newest first. A failure says so in words, not by colour alone. */
export function ActivityPanel({ list, spaces, onClose }: { list: Entry[]; spaces: number; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => dialog.current!.showModal(), []);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const working = list.filter((e) => e.state === 'working');
  const ended = list.filter((e) => e.state !== 'working');
  const named = spaces > 1;
  return (
    <dialog
      ref={dialog}
      className="activity-panel"
      aria-labelledby="activity-title"
      onClose={onClose}
      onClick={(e) => e.target === dialog.current && dialog.current.close()}
    >
      <header>
        <h2 id="activity-title">Activity</h2>
        <button type="button" className="icon" aria-label="Close activity" onClick={() => dialog.current?.close()}>
          <X size={20} aria-hidden />
        </button>
      </header>
      <div className="body" role="status" aria-live="polite">
        <section aria-label="In progress">
          <h3>In progress · {working.length}</h3>
          {working.length ? (
            <ul>
              {working.map((e) => (
                <Row key={e.id} entry={e} now={now} named={named} />
              ))}
            </ul>
          ) : (
            <p className="empty">Nothing is going on right now.</p>
          )}
        </section>
        <section aria-label="Recent">
          <h3>Recent</h3>
          {ended.length ? (
            <ul>
              {ended.map((e) => (
                <Row key={e.id} entry={e} now={now} named={named} />
              ))}
            </ul>
          ) : (
            <p className="empty">Saved changes, uploads and background work will be listed here while Canopy is open.</p>
          )}
        </section>
      </div>
    </dialog>
  );
}
