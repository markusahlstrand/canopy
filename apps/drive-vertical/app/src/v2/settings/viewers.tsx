import { lazy, Suspense, useState } from 'react';
import { Blocks, Plus, Trash2 } from 'lucide-react';
import { fetched } from '../../updated';
import type { SectionProps } from '../data';
import { BUILT_IN, viewerFor } from '../documents/viewers';
import { always, letSave, removeViewer, takes, useOwnViewers, type OwnViewer } from '../documents/viewers/own';
import { PageGuard } from '../page-guard';
import { Confirm, Pending, ReadError } from '../ui';
import { why } from './why';

const AddViewer = lazy(fetched(() => import('./add-viewer')));

type Row = { kinds: string[]; options: { id: string; title: string }[]; now: string };
/**
 * The kinds of file there is a choice for: those one's own viewers take that Canopy or another of them takes too.
 * Kinds with the same choice and the same answer share a line, since one viewer may take fifty.
 */
export function choices(viewers: OwnViewer[]): Row[] {
  const mine = viewers.filter((v) => !v.everyone);
  const rows = new Map<string, Row>();
  // A pattern of two endings, or of a whole family (`image/*`), is no one kind: `Open with` says which one is meant.
  const kinds = new Set(mine.flatMap((v) => [...v.kinds, ...v.match.map((m) => m.toLowerCase()).filter((m) => /^\.[a-z0-9][a-z0-9_+-]{0,19}$/.test(m))]));
  for (const kind of [...kinds].sort()) {
    const file = kind.startsWith('.') ? { name: 'x' + kind, mime: 'application/octet-stream' } : { name: 'x', mime: kind };
    const builtIn = viewerFor(file);
    const own = mine.filter((v) => takes(v.match, file));
    const options = [...(builtIn ? [{ id: builtIn.id, title: `${builtIn.title} (comes with Canopy)` }] : []), ...own.map((v) => ({ id: v.id, title: v.title }))];
    const now = own.find((v) => v.kinds.includes(kind))?.id ?? options[0]?.id;
    if (!now || options.length < 2) continue;
    const key = [now, ...options.map((o) => o.id)].join(' ');
    const row = rows.get(key);
    if (row) row.kinds.push(kind);
    else rows.set(key, { kinds: [kind], options, now });
  }
  return [...rows.values()];
}
const some = (kinds: string[], most = 4) => (kinds.length > most + 1 ? `${kinds.slice(0, most).join(', ')} and ${kinds.length - most} more` : kinds.join(', '));

export default function Viewers({ visible, current }: Pick<SectionProps, 'visible' | 'current'>) {
  const { viewers, answers } = useOwnViewers();
  const [adding, add] = useState(false);
  const [removing, remove] = useState<OwnViewer>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const work = async (task: () => Promise<unknown>) => {
    setBusy(true);
    fail('');
    try {
      await task();
      return true;
    } catch (e) {
      fail(why(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const rows = choices(viewers);
  /** As it was just ticked, until the space says the same. */
  const [ticked, tick] = useState<{ id: string; on: boolean }>();
  if (ticked && viewers.find((v) => v.id === ticked.id)?.saves === ticked.on) tick(undefined);
  return (
    <section aria-label="Viewers" className="viewers-page">
      <div className="viewers-head">
        <p className="muted">A viewer shows one kind of file. Those you add work in all your spaces, and each is shut in: it is given the file you open, and nothing else. It can change that file only if you let it.</p>
        <wa-button variant="brand" size="small" onClick={() => add(true)}>
          <Plus slot="start" size={16} aria-hidden />
          Add a viewer
        </wa-button>
      </div>
      {error && <p role="alert">{error}</p>}
      {answers.map((a) => (
        <ReadError key={a.space.site.slug} space={a.space} name="Viewers" error={a.error} />
      ))}
      {rows.length > 0 && (
        <section className="panel viewer-kinds" aria-labelledby="viewer-kinds">
          <h3 id="viewer-kinds">Used for</h3>
          {rows.map((row) => (
            <label key={row.kinds.join()} title={row.kinds.join(', ')}>
              <span>{some(row.kinds)}</span>
              <select disabled={busy} value={row.now} onChange={(e) => void work(() => always(row.kinds, viewers.find((v) => v.id === e.currentTarget.value), viewers))}>
                {row.options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </section>
      )}
      <section className="panel viewer-list" aria-labelledby="viewers-own">
        <h3 id="viewers-own">Added by you</h3>
        <Pending of={answers} empty={!viewers.length} as="rows" rows={2}>
          Loading your viewers…
        </Pending>
        {viewers.length > 0 && (
          <ul>
            {viewers.map((v) => (
              <li key={v.id}>
                <span className="viewer-icon">
                  <Blocks size={20} aria-hidden />
                </span>
                <div>
                  <strong>{v.title}</strong>
                  {v.manifest.description && <p>{v.manifest.description}</p>}
                  <small title={v.match.join(', ')}>{some(v.match)}</small>
                  <small>
                    {v.hosts.length ? `May fetch from ${v.hosts.join(', ')}` : 'Has no network'} · {v.everyone ? `For everyone in ${v.space.site.name}` : `Kept in ${v.space.site.name}`}
                    {v.row.source_ref && ` · From ${v.row.source_ref}`}
                  </small>
                  {v.asksToSave && (
                    <label className="may-save">
                      <input type="checkbox" checked={ticked?.id === v.id ? ticked.on : v.saves} disabled={busy} onChange={(e) => {
                        const on = e.currentTarget.checked;
                        tick({ id: v.id, on });
                        void work(() => letSave(v, on)).then((done) => done || tick(undefined));
                      }} />
                      <span>May save the text files you open with it</span>
                    </label>
                  )}
                </div>
                <wa-button size="small" appearance="plain" title="Remove" disabled={busy} onClick={() => remove(v)}>
                  <Trash2 size={18} aria-hidden />
                  <span className="wa-visually-hidden">Remove {v.title}</span>
                </wa-button>
              </li>
            ))}
          </ul>
        )}
        {!viewers.length && !answers.some((a) => a.loading) && <p className="muted">None yet. Word, Excel and mail files are among those Canopy cannot show by itself.</p>}
      </section>
      <section className="panel viewer-list" aria-labelledby="viewers-canopy">
        <h3 id="viewers-canopy">Come with Canopy</h3>
        <p className="muted">{BUILT_IN.map((v) => v.title).join(', ')}.</p>
      </section>
      {adding && (
        <PageGuard what="page" auto={false}>
          <Suspense fallback={null}>
            <AddViewer spaces={visible} current={current} viewers={viewers} onClose={() => add(false)} />
          </Suspense>
        </PageGuard>
      )}
      {removing && (
        <Confirm title={`Remove ${removing.title}?`} confirm="Remove" disabled={busy} onClose={() => remove(undefined)} onConfirm={() => void work(() => removeViewer(removing)).then(() => remove(undefined))}>
          <p>Your files stay as they are. Those it showed are shown by Canopy again, where it can.</p>
        </Confirm>
      )}
    </section>
  );
}
