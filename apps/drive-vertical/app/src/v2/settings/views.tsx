import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Plus, X } from 'lucide-react';
import type { SpaceView, ViewKey } from '../../../../src/space-settings';
import { useActive, type Space } from '../data';
import { LEVEL_NAME, levelsOf } from '../documents/levels';
import { viewHref } from '../documents/links';
import { Menu } from '../menu';
import { useHash } from '../route';
import { Loading, Modal, SectionLink } from '../ui';
import { MOST_LEVELS, MOST_VIEWS, ready, saveView, unused, type ViewDraft } from './sorting';
import { useWork, type Settings } from './use-settings';

/** Other ways to see the space's documents than by folder. */
export function Views({ space, settings, unread, change }: { space: Space } & Settings) {
  const { slug } = space.site;
  const active = useActive();
  const { busy, error, said, work, clear } = useWork(slug);
  const [open, edit] = useState<{ base?: SpaceView; draft: ViewDraft }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const asked = useHash() === '#space-views';
  const known = !!settings;
  // Sent here from the documents: the rest of the page is above.
  useEffect(() => {
    if (!active || !asked || !known) return;
    heading.current?.scrollIntoView({ block: 'center' });
    heading.current?.focus({ preventScroll: true });
  }, [active, asked, known]);
  const views = settings?.views ?? [];
  const start = (draft: ViewDraft, base?: SpaceView) => {
    clear();
    edit({ base, draft });
  };
  const save = (draft: ViewDraft | null) =>
    work(
      async () => {
        await change((now) => saveView(now, open?.base, draft));
        return draft ? 'Saved.' : 'Removed.';
      },
      () => edit(undefined),
    );
  const some = ready(views);
  return (
    <section aria-labelledby="space-views" className="panel space-sorting">
      <div className="sorting-head">
        <h3 id="space-views" ref={heading} tabIndex={-1}>
          Views
        </h3>
        {settings && views.length < MOST_VIEWS && (
          <Menu
            size="small"
            appearance="outlined"
            about="Add a view"
            items={[
              ...some.map((one, i) => ({ value: String(i), label: one.name })),
              { value: 'other', label: 'Another…', divided: !!some.length },
            ]}
            onSelect={(value) => start({ ...(some[Number(value)] ?? { name: '', groupBy: ['category'] }), first: false })}
          >
            <Plus size={16} aria-hidden /> Add<span className="wa-visually-hidden"> a view</span>
          </Menu>
        )}
      </div>
      <p className="muted">Show the space by what its documents carry instead of by folder. Nothing is moved, and a new document finds its place by itself.</p>
      {!settings
        ? !unread && <Loading as="rows" rows={1}>Loading views…</Loading>
        : !!views.length && (
            <ul className="view-list">
              {views.map((view) => {
                const first = view.id === settings.defaultView;
                return (
                  <li key={view.id}>
                    <button type="button" onClick={() => start({ name: view.name, groupBy: view.groupBy, first }, view)}>
                      <span className="grow">
                        <strong>
                          <span className="wa-visually-hidden">Edit </span>
                          {view.name}
                        </strong>
                        <small>
                          {levelsOf(view)}
                          {first && ' · The space opens like this'}
                        </small>
                      </span>
                    </button>
                    <SectionLink href={viewHref(space, view.id)}>
                      Open<span className="wa-visually-hidden"> {view.name}</span>
                    </SectionLink>
                  </li>
                );
              })}
            </ul>
          )}
      {(unread || (error && !open)) && <p role="alert">{unread || error}</p>}
      <p role="status">{!open && (busy ? 'Working…' : said)}</p>
      {open && (
        <ViewDialog base={open.base} from={open.draft} busy={busy} error={error} onEdit={clear} onSave={save} onClose={() => (clear(), edit(undefined))} />
      )}
    </section>
  );
}

function ViewDialog({ base, from, busy, error, onEdit, onSave, onClose }: { base?: SpaceView; from: ViewDraft; busy: boolean; error: string; onEdit: () => void; onSave: (draft: ViewDraft | null) => void; onClose: () => void }) {
  const [draft, put] = useState(from);
  const set = (next: ViewDraft) => {
    put(next);
    onEdit();
  };
  const { groupBy } = draft;
  const free = unused(groupBy);
  return (
    <Modal small title={base ? 'Edit view' : 'Add a view'} onClose={() => !busy && onClose()}>
      <form
        className="sorting-form"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.name.trim() && !busy) onSave(draft);
        }}
      >
        <label>
          Name
          <input type="text" autoFocus maxLength={60} value={draft.name} disabled={busy} onChange={(e) => set({ ...draft, name: e.target.value })} />
        </label>
        <fieldset disabled={busy}>
          <legend>Show by</legend>
          <ol className="levels">
            {groupBy.map((key, depth) => (
              <li key={key}>
                {depth > 0 && <ChevronRight size={16} aria-hidden />}
                <select
                  aria-label={`Level ${depth + 1}`}
                  value={key}
                  onChange={(e) => set({ ...draft, groupBy: groupBy.map((k, d) => (d === depth ? (e.target.value as ViewKey) : k)) })}
                >
                  {[key, ...free].map((k) => (
                    <option key={k} value={k}>
                      {LEVEL_NAME[k]}
                    </option>
                  ))}
                </select>
                {groupBy.length > 1 && (
                  <button type="button" className="drop" aria-label={`Remove level ${depth + 1}`} title="Remove" onClick={() => set({ ...draft, groupBy: groupBy.filter((k) => k !== key) })}>
                    <X size={16} aria-hidden />
                  </button>
                )}
              </li>
            ))}
            {groupBy.length < MOST_LEVELS && free[0] && (
              <li>
                <button type="button" className="more" onClick={() => set({ ...draft, groupBy: [...groupBy, free[0]!] })}>
                  Add a level
                </button>
              </li>
            )}
          </ol>
        </fieldset>
        <label className="tick">
          <input type="checkbox" checked={draft.first} disabled={busy} onChange={(e) => set({ ...draft, first: e.target.checked })} />
          <span>
            Open the space like this
            <small>For everyone in it, until they choose something else.</small>
          </span>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          {base && (
            <wa-button className="apart" variant="danger" appearance="plain" disabled={busy} onClick={() => onSave(null)}>
              Remove
            </wa-button>
          )}
          <wa-button disabled={busy} onClick={onClose}>
            Cancel
          </wa-button>
          <wa-button variant="brand" type="submit" disabled={busy || !draft.name.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </wa-button>
        </div>
      </form>
    </Modal>
  );
}
