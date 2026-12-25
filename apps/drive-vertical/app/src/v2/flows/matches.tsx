import { useEffect, useRef, useState } from 'react';
import { previewFlow, type FlowPreview } from '../../api';
import { DocumentIcon } from '../documents/display';
import { Loading } from '../ui';
import type { Draft } from './steps';

const SHOWN = 6;
const WAIT_MS = 600;

export type Checked = { key: string; result: FlowPreview };
/** Which documents that are there now would be acted on, asked again as the flow changes. No model is asked. */
export function useMatches({ id, graph }: Draft, key: string, whole: boolean) {
  const [checked, set] = useState<Checked>();
  const [error, fail] = useState('');
  const [turn, again] = useState(0);
  const latest = useRef(graph);
  latest.current = graph;
  useEffect(() => {
    fail('');
    if (!whole || checked?.key === key) return;
    let left = false;
    const timer = setTimeout(() => {
      previewFlow({ id, graph: latest.current }).then(
        (result) => left || set({ key, result }),
        (e) => left || fail(e instanceof Error && e.message ? e.message : 'Could not look.'),
      );
    }, checked ? WAIT_MS : 0);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [id, key, whole, turn]);
  return { result: whole && checked?.key === key ? checked.result : undefined, error, again: () => again((n) => n + 1) };
}

/** `already`: whether to act on them too when saving, where that can be asked. */
export function Matches({ result, error, whole, again, spaceName, several, note, already, onAlready }: {
  result?: FlowPreview; error: string; whole: boolean; again: () => void; spaceName: (slug: string) => string; several: boolean; note?: string;
  already?: boolean; onAlready: (on: boolean) => void;
}) {
  const left = result?.matches.filter((m) => !m.handled) ?? [];
  const more = result ? result.matched - Math.min(SHOWN, result.matches.length) : 0;
  return (
    <section className="matches" aria-label="Documents there now">
      <h3>Documents there now</h3>
      {!whole ? (
        <p className="muted">When every step is filled in, the documents this flow would act on show here.</p>
      ) : error ? (
        <p role="alert" className="problem">
          {error}{' '}
          <wa-button size="small" appearance="outlined" onClick={again}>
            Try again
          </wa-button>
        </p>
      ) : !result ? (
        <Loading as="rows" rows={3}>Looking at the documents…</Loading>
      ) : (
        <>
          <p role="status">
            {result.matched ? (
              <>
                <strong>{result.matched.toLocaleString()}</strong> of {result.scanned.toLocaleString()}
                {result.truncated && ', the first it looked at,'} would be acted on
                {result.uncertain > 0 && (result.uncertain === result.matched ? ', if the model says so' : `, ${result.uncertain.toLocaleString()} of them only if the model says so`)}.
              </>
            ) : (
              result.scanned ? `None of the ${result.scanned.toLocaleString()} there would be acted on.` : 'There are none yet.'
            )}
          </p>
          {result.matches.length > 0 && (
            <ul>
              {result.matches.slice(0, SHOWN).map((m) => (
                <li key={m.space + ' ' + m.fileId}>
                  <DocumentIcon name={m.name} />
                  <span className="grow">
                    {m.name}
                    <small>
                      {[several && spaceName(m.space), m.folderPath || 'Top level'].filter(Boolean).join(' › ')}
                      {m.filedIn?.map((where) => ` → ${where}`)}
                    </small>
                    {m.handled && <small>Done before, so it is left alone</small>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {more > 0 && <p className="muted">And {more.toLocaleString()} more.</p>}
          {note && <p className="muted">{note}</p>}
          {already !== undefined && left.length > 0 && (
            <label className="tick">
              <input type="checkbox" checked={already} onChange={(e) => onAlready(e.target.checked)} />
              <span>
                Act on these too when I save
                <small>Without it, only on what comes from now on.</small>
              </span>
            </label>
          )}
        </>
      )}
    </section>
  );
}
