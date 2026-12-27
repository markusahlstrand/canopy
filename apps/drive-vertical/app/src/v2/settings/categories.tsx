import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { listFlows, sortDocuments, suggestCategories, type CategorySuggestions } from '../../api';
import type { SpaceCategory } from '../../../../src/space-settings';
import { useActive, type Space } from '../data';
import { Confirm, Loading, Modal } from '../ui';
import { addCommon, COMMON, flowsAsking, MOST_CATEGORIES, refuseCategory, saveCategory, type CategoryDraft } from './sorting';
import { useArrival, useWork, type Settings } from './use-settings';

const SORTING = 'Sorting the documents here. Follow it in Activity.';
type Suggestion = CategorySuggestions['suggestions'][number];

/** How soon to ask again while they are worked out: a model reads a list in seconds, and sorting a large space takes minutes. */
const wait = (asked: number) => (asked < 15 ? 4_000 : 30_000);
/** Categories the space could use. Nothing is said when there are none, or when it can not be found out. */
function useSuggestions(slug: string, on: boolean) {
  const active = useActive();
  const [state, set] = useState<CategorySuggestions>();
  useEffect(() => {
    if (!on || !active) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = (asked: number) =>
      suggestCategories(slug).then(
        (now) => {
          if (left) return;
          set(now);
          if (now.looking) timer = setTimeout(() => void ask(asked + 1), wait(asked));
        },
        () => left || set(undefined),
      );
    void ask(0);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [slug, on, active]);
  const drop = (name: string) => set((now) => now && { ...now, suggestions: now.suggestions.filter((one) => one.name !== name) });
  return { suggestions: state?.suggestions ?? [], looking: !!state?.looking, drop };
}

/** What the documents of a space are sorted into, by the model that reads them or by hand. */
export function Categories({ space, settings, unread, change }: { space: Space } & Settings) {
  const { slug, name } = space.site;
  const { busy, error, said, work, clear } = useWork(slug);
  const [open, edit] = useState<{ base?: SpaceCategory; suggested?: Suggestion }>();
  const heading = useArrival<HTMLHeadingElement>('#space-categories', !!settings);
  const list = settings?.categories ?? [];
  const reads = !!settings?.autoLabel;
  const { suggestions: found, looking, drop } = useSuggestions(slug, reads);
  // One that was added by its name in another way is not suggested any more.
  const suggestions = found.filter((one) => !list.some((c) => c.name.toLowerCase() === one.name.toLowerCase()));
  const start = (base?: SpaceCategory, suggested?: Suggestion) => {
    clear();
    edit({ base, suggested });
  };
  const save = (draft: CategoryDraft | null, sort: boolean) =>
    work(
      async () => {
        await change((now) => saveCategory(now, open?.base, draft));
        if (open?.suggested) drop(open.suggested.name);
        if (!sort) return draft ? 'Saved.' : 'Removed.';
        // Saved whatever comes of the sorting, which can be asked for again.
        return sortDocuments(slug).then(
          () => 'Saved. ' + SORTING,
          () => 'Saved, but the documents here could not be sorted now. Try again below.',
        );
      },
      () => edit(undefined),
    );
  const refuse = (name: string) =>
    work(async () => {
      await change((now) => refuseCategory(now, name));
      drop(name);
      return `${name} will not be suggested again.`;
    });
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
      {!!settings && (looking || !!suggestions.length) && list.length < MOST_CATEGORIES && (
        <div className="category-suggestions">
          <h4>Suggested</h4>
          {looking ? (
            <p className="muted">Looking at the documents that fit none…</p>
          ) : (
            <ul>
              {suggestions.map((one) => (
                <li key={one.name}>
                  <div>
                    <strong>{one.name}</strong>
                    {one.hint && <p>{one.hint}</p>}
                    <p className="muted">
                      {one.count} documents, such as {one.examples.slice(0, 2).join(' and ')}
                    </p>
                  </div>
                  <span className="suggestion-actions">
                    <wa-button size="small" appearance="plain" disabled={busy} onClick={() => void refuse(one.name)}>
                      Dismiss<span className="wa-visually-hidden"> {one.name}</span>
                    </wa-button>
                    <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => start(undefined, one)}>
                      Add<span className="wa-visually-hidden"> {one.name}</span>
                    </wa-button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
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
          <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => void work(() => sortDocuments(slug).then(() => SORTING))}>
            Sort documents already here
          </wa-button>
        </div>
      )}
      {(unread || (error && !open)) && <p role="alert">{unread || error}</p>}
      <p role="status">{!open && (busy ? 'Working…' : said)}</p>
      {open && (
        <CategoryDialog key={open.base?.id ?? ''} space={space} base={open.base} suggested={open.suggested} sorts={reads} busy={busy} error={error} onEdit={clear} onSave={save} onClose={() => (clear(), edit(undefined))} />
      )}
    </section>
  );
}

type DialogProps = { space: Space; base?: SpaceCategory; suggested?: Suggestion; sorts: boolean; busy: boolean; error: string; onEdit: () => void; onSave: (draft: CategoryDraft | null, sort: boolean) => void; onClose: () => void };
function CategoryDialog({ space, base, suggested, sorts, busy, error, onEdit, onSave, onClose }: DialogProps) {
  const [draft, put] = useState<CategoryDraft>({ name: (base ?? suggested)?.name ?? '', hint: (base ?? suggested)?.hint ?? '' });
  const [sort, setSort] = useState(sorts);
  const set = (next: CategoryDraft) => {
    put(next);
    onEdit();
  };
  const [removing, remove] = useState(false);
  if (removing && base) return <Remove space={space} base={base} busy={busy} error={error} onConfirm={() => onSave(null, false)} onClose={onClose} />;
  return (
    <Modal small title={base ? 'Edit category' : 'Add a category'} onClose={() => !busy && onClose()}>
      <form
        className="sorting-form"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.name.trim() && !busy) onSave(draft, sort);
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
        {sorts && (
          <label className="tick">
            <input type="checkbox" checked={sort} disabled={busy} onChange={(e) => setSort(e.target.checked)} />
            <span>
              Sort the documents already here
              <small>Each is put where it fits best. Categories people have chosen stay.</small>
            </span>
          </label>
        )}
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
