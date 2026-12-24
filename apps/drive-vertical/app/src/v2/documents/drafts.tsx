import { createContext, useContext, useState, type ReactNode } from 'react';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';

type Fields = {
  details: { description: string; labels: string; revision: number };
  pin: string;
  comment: { body: string; key: string; pending?: boolean; error?: string };
  /** The file's own text, the version it was made from, and what that said. */
  text: { body: string; base: string; was: string };
};
function identity(value: Fields[keyof Fields] | undefined) {
  return typeof value === 'object' && 'key' in value ? value.key : value;
}
type Store = Map<string, Fields[keyof Fields]>;
const Context = createContext<ReturnType<typeof useDraftStore> | null>(null);
function useDraftStore() {
  const [values, set] = useState<Store>(() => new Map());
  useLeaveWarning(values.size > 0);
  // Not unsaved text, so leaving is not warned about.
  const [kept, keep] = useState<Map<string, unknown[]>>(() => new Map());
  return { values, set, kept, keep };
}
export function FileDrafts({ children }: { children: ReactNode }) {
  const store = useDraftStore();
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

/**
 * What outlives a file's sections: the ways to undo what was corrected from them. It is changed by function,
 * so an answer that arrives after its section has gone still lands.
 */
export function useKept<T>(space: Space, id: string) {
  const { kept, keep } = useContext(Context)!;
  const key = JSON.stringify([space.site.slug, id]);
  const change = (next: (all: T[]) => T[]) =>
    keep((previous) => new Map(previous).set(key, next((previous.get(key) ?? []) as T[])));
  return [(kept.get(key) ?? []) as T[], change] as const;
}

// Breadcrumbs, history and filters unmount individual file panels. Only
// discard a saved field if it still contains the draft that was submitted.
export function useFileDraft<K extends keyof Fields>(space: Space, id: string, field: K) {
  const { values, set } = useContext(Context)!;
  const key = JSON.stringify([space.site.slug, id, field]);
  const value = values.get(key) as Fields[K] | undefined;
  function change(next: Fields[K] | undefined) {
    set((previous) => {
      if (next === undefined && identity(previous.get(key)) !== identity(value)) return previous;
      const updated = new Map(previous);
      if (next === undefined) updated.delete(key);
      else updated.set(key, next);
      return updated;
    });
  }
  return [value, change] as const;
}

/** The text of a file as it is being written. The editor says when it is no more, so nothing here compares. */
export function useTextDraft(space: Space, id: string) {
  const { values, set } = useContext(Context)!;
  const key = JSON.stringify([space.site.slug, id, 'text']);
  const change = (next: Fields['text'] | undefined) =>
    set((previous) => {
      if (!next && !previous.has(key)) return previous;
      const updated = new Map(previous);
      if (next) updated.set(key, next);
      else updated.delete(key);
      return updated;
    });
  return [values.get(key) as Fields['text'] | undefined, change] as const;
}

/** Is there text typed about this file that was never saved? For one that is asked about after the page it was typed on has gone. */
export function useHasUnsavedText() {
  const store = useContext(Context);
  return (space: Space, id: string) =>
    (['text', 'comment', 'details', 'pin'] as const).some((field) => {
      const value = store?.values.get(JSON.stringify([space.site.slug, id, field])) as
        | { body?: string; description?: string; labels?: string }
        | string
        | undefined;
      // An emptied text is a change like any other.
      if (field === 'text') return !!value;
      return typeof value === 'string' ? !!value.trim() : !!(value?.body?.trim() || value?.description?.trim() || value?.labels?.trim());
    });
}
/** What a person has typed about a file and not saved, as text they can still take with them. */
export function useUnsavedText(space: Space, id: string) {
  const store = useContext(Context);
  const key = (field: keyof Fields) => JSON.stringify([space.site.slug, id, field]);
  const of = <K extends keyof Fields>(field: K) => store?.values.get(key(field)) as Fields[K] | undefined;
  const details = of('details');
  const texts = [
    { label: 'Text', text: of('text')?.body },
    { label: 'Comment', text: of('comment')?.body },
    { label: 'Description', text: details?.description },
    { label: 'Labels', text: details?.labels },
    { label: 'Display name', text: of('pin') },
  ].filter((one): one is { label: string; text: string } => !!one.text?.trim());
  const discard = () =>
    store?.set((previous) => {
      const next = new Map(previous);
      for (const field of ['text', 'comment', 'details', 'pin'] as const) next.delete(key(field));
      return next;
    });
  return { texts, discard };
}
/** Where a file was, and is no more: what was typed about it and not saved. */
export function UnsavedText({ space, id }: { space: Space; id: string }) {
  const { texts, discard } = useUnsavedText(space, id);
  if (!texts.length) return null;
  return (
    <div className="editor unsaved-text" role="group" aria-label="Unsaved text">
      <p>You had not saved this. Copy it if you want to keep it.</p>
      {texts.map(({ label, text }) => (
        <label key={label}>
          {label}
          <textarea readOnly value={text} />
        </label>
      ))}
      <wa-button onClick={discard}>Discard this text</wa-button>
    </div>
  );
}
