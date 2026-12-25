import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { listFlows } from '../../api';
import type { SpaceCategory } from '../../../../src/space-settings';
import type { Space } from '../data';
import { Confirm, Loading, Modal } from '../ui';
import { readDocuments, underWay } from './reading';
import { addCommon, COMMON, flowsAsking, MOST_CATEGORIES, saveCategory, type CategoryDraft } from './sorting';
import { useArrival, useWork, type Settings } from './use-settings';

/** What the documents of a space are sorted into, by the model that reads them or by hand. */
export function Categories({ space, settings, unread, change }: { space: Space } & Settings) {
  const { slug, name } = space.site;
  const { busy, error, said, work, clear } = useWork(slug);
  const [open, edit] = useState<{ base?: SpaceCategory }>();
  const [asking, ask] = useState(false);
  const heading = useArrival<HTMLHeadingElement>('#space-categories', !!settings);
  const list = settings?.categories ?? [];
  const start = (base?: SpaceCategory) => {
    clear();
    edit({ base });
  };
  const save = (draft: CategoryDraft | null) =>
    work(
      async () => {
        await change((now) => saveCategory(now, open?.base, draft));
        return draft ? 'Saved.' : 'Removed.';
      },
      () => edit(undefined),
    );
  return (
    <section aria-labelledby="space-categories" className="panel space-sorting">
      <h3 id="space-categories" ref={heading} tabIndex={-1}>
        Categories
      </h3>
      <p className="muted">
        What each document is, one for each. Flows can act on it, and a view can show the space by it.
        {settings && !settings.autoLabel && ' Turn on Summaries above to have documents sorted as they come in.'}
      </p>
      {!settings ? (
        !unread && <Loading as="rows" rows={1}>Loading categories…</Loading>
      ) : (
        <ul className="category-list">
          {list.map((category) => (
            <li key={category.id}>
              <button type="button" title={category.hint} onClick={() => start(category)}>
                <span className="wa-visually-hidden">Edit </span>
                {category.name}
              </button>
            </li>
          ))}
          {list.length < MOST_CATEGORIES && (
            <li>
              <button type="button" className="add" onClick={() => start()}>
                <Plus size={16} aria-hidden />
                Add<span className="wa-visually-hidden"> a category</span>
              </button>
            </li>
          )}
        </ul>
      )}
      {settings && !list.length && (
        <div className="actions">
          <wa-button
            size="small"
            appearance="outlined"
            disabled={busy}
            onClick={() =>
              work(async () => {
                await change(addCommon);
                return 'Saved.';
              })
            }
          >
            Start with {COMMON.length} common ones
          </wa-button>
          <span className="muted">{COMMON.map((c) => c.name).join(', ')}</span>
        </div>
      )}
      {!!list.length && settings?.autoLabel && (
        <div className="actions">
          <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => ask(true)}>
            Sort documents already here
          </wa-button>
        </div>
      )}
      {(unread || (error && !open)) && <p role="alert">{unread || error}</p>}
      <p role="status">{!open && (busy ? 'Working…' : said)}</p>
      {open && (
        <CategoryDialog key={open.base?.id ?? ''} space={space} base={open.base} busy={busy} error={error} onEdit={clear} onSave={save} onClose={() => (clear(), edit(undefined))} />
      )}
      {asking && (
        <Modal small title="Sort documents already here" onClose={() => ask(false)}>
          <p>
            A model reads every document in {name} again and puts each in the category that fits. It also adds to their tags where
            it finds something new. Categories people have chosen stay.
          </p>
          <div className="dialog-actions">
            <wa-button onClick={() => ask(false)}>Cancel</wa-button>
            <wa-button
              variant="brand"
              onClick={() => {
                ask(false);
                void work(async () => {
                  const queued = await readDocuments(slug, true);
                  return queued ? underWay(queued) : 'There is nothing to read here.';
                });
              }}
            >
              Sort them
            </wa-button>
          </div>
        </Modal>
      )}
    </section>
  );
}

type DialogProps = { space: Space; base?: SpaceCategory; busy: boolean; error: string; onEdit: () => void; onSave: (draft: CategoryDraft | null) => void; onClose: () => void };
function CategoryDialog({ space, base, busy, error, onEdit, onSave, onClose }: DialogProps) {
  const [draft, put] = useState<CategoryDraft>({ name: base?.name ?? '', hint: base?.hint ?? '' });
  const set = (next: CategoryDraft) => {
    put(next);
    onEdit();
  };
  const [removing, remove] = useState(false);
  if (removing && base) return <Remove space={space} base={base} busy={busy} error={error} onConfirm={() => onSave(null)} onClose={onClose} />;
  return (
    <Modal small title={base ? 'Edit category' : 'Add a category'} onClose={() => !busy && onClose()}>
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
        <label>
          What belongs here
          <textarea rows={2} maxLength={200} value={draft.hint} disabled={busy} onChange={(e) => set({ ...draft, hint: e.target.value })} />
          <small>One sentence, for the model that sorts. It can be left out.</small>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          {base && (
            <wa-button className="apart" variant="danger" appearance="plain" disabled={busy} onClick={() => remove(true)}>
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

function Remove({ space, base, busy, error, onConfirm, onClose }: { space: Space; base: SpaceCategory; busy: boolean; error: string; onConfirm: () => void; onClose: () => void }) {
  const [flows, setFlows] = useState<string[] | null>();
  useEffect(() => {
    let left = false;
    listFlows().then(
      (all) => left || setFlows(flowsAsking(all.flows, space.site.slug, base.id).map((flow) => flow.name)),
      () => left || setFlows(null),
    );
    return () => void (left = true);
  }, [space, base]);
  return (
    <Confirm title={`Remove ${base.name}?`} confirm={busy ? 'Removing…' : 'Remove'} disabled={busy || flows === undefined} onConfirm={onConfirm} onClose={() => !busy && onClose()}>
      <p>No document is put in it any more. Those that are in it stay, and keep it until they are given another.</p>
      {flows === null && <p>Could not check whether a flow asks for it.</p>}
      {!!flows?.length && (
        <p role="alert">
          {flows.length === 1 ? `The flow “${flows[0]}” asks for it` : `These flows ask for it: ${flows.join(', ')}. They`}
          {flows.length === 1 ? ', and will' : ' will'} not act on new documents any more.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </Confirm>
  );
}
