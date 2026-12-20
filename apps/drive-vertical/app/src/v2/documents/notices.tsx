import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import './notices.css';

/** How long a word that something was done stays. One that says something failed stays until it is put away. */
const DONE_MS = 6000;

type Done = { key: string; text: string };
type Api = {
  /** The one corner every notification is drawn in. */
  corner: HTMLElement | null;
  /** Say once that these changes were done, however many parts of the page saw it. */
  done: (ids: string[], text: (fresh: string[]) => string) => void;
  /** A change that is asked for again may be said to be done again. */
  again: (ids: string[]) => void;
  /** Something else lies along the bottom edge: the notifications stay above it. */
  under: (element: HTMLElement) => () => void;
  claim: (key: string, owner: string, preferred: boolean) => () => void;
  owns: (key: string, owner: string) => boolean;
};
const Context = createContext<Api | null>(null);
export const useNotices = () => useContext(Context)!;

/**
 * True for one of the parts that show the same thing, so it is in the corner once. A part that can do
 * something about it comes before one that can only say it, however late it is drawn.
 */
export function useSole(key: string, preferred = false) {
  const { claim, owns } = useNotices();
  const owner = useId();
  useEffect(() => claim(key, owner, preferred), [claim, key, owner, preferred]);
  return owns(key, owner);
}

/** Keeps the notifications above an element for as long as it is drawn. */
export function useUnder() {
  const { under } = useNotices();
  const [element, set] = useState<HTMLElement | null>(null);
  useEffect(() => (element ? under(element) : undefined), [element, under]);
  return set;
}

/** One notification. With `lasts` it goes by itself, but never while it is hovered or has the focus. */
export function Notice({
  id,
  error,
  holds,
  lasts,
  text,
  onEnd,
  children,
}: {
  id: string;
  error?: boolean;
  /** A reload for a new version would take it away, so none happens while it is on screen. */
  holds?: boolean;
  lasts?: number;
  text: ReactNode;
  onEnd?: () => void;
  /** What can be done about it. */
  children?: ReactNode;
}) {
  const [hovered, hover] = useState(false);
  const [focused, focus] = useState(false);
  const held = hovered || focused;
  const end = useRef(onEnd);
  end.current = onEnd;
  useEffect(() => {
    if (!lasts || held) return;
    const timer = setTimeout(() => end.current?.(), lasts);
    return () => clearTimeout(timer);
  }, [lasts, held, text]);
  return (
    <div
      className="corner-note"
      data-note={id}
      data-error={error || undefined}
      data-holds-reload={holds || undefined}
      role={error ? 'alert' : undefined}
      onPointerEnter={() => hover(true)}
      onPointerLeave={() => hover(false)}
      onFocus={() => focus(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && focus(false)}
    >
      <span>{text}</span>
      {children}
    </div>
  );
}

/**
 * The lower right corner, above every section and the document panel: what was done, the Undo of a
 * delete, and what went wrong. Stacked, the newest nearest the corner.
 */
export function Notices({ children }: { children: ReactNode }) {
  const [corner, set] = useState<HTMLDivElement | null>(null);
  const [said, say] = useState<Done[]>([]);
  const told = useRef(new Set<string>());
  const [claims, setClaims] = useState<ReadonlyMap<string, { owner: string; preferred: boolean }[]>>(new Map());
  const [heights, setHeights] = useState<ReadonlyMap<HTMLElement, number>>(new Map());

  const actions = useMemo(
    () => ({
      done(ids: string[], text: (fresh: string[]) => string) {
        const fresh = ids.filter((id) => !told.current.has(id));
        if (!fresh.length) return;
        fresh.forEach((id) => told.current.add(id));
        const key = 'done ' + fresh.join(' ');
        say((all) => [...all.filter((n) => n.key !== key), { key, text: text(fresh) }]);
      },
      again(ids: string[]) {
        ids.forEach((id) => told.current.delete(id));
      },
      claim(key: string, owner: string, preferred: boolean) {
        const change = (to: (owners: { owner: string; preferred: boolean }[]) => { owner: string; preferred: boolean }[]) =>
          setClaims((all) => new Map(all).set(key, to(all.get(key) ?? [])));
        change((owners) => [...owners, { owner, preferred }]);
        return () => change((owners) => owners.filter((o) => o.owner !== owner));
      },
      under(element: HTMLElement) {
        const measure = new ResizeObserver(() =>
          setHeights((all) => new Map(all).set(element, element.offsetHeight)),
        );
        measure.observe(element);
        return () => {
          measure.disconnect();
          setHeights((all) => {
            const next = new Map(all);
            next.delete(element);
            return next;
          });
        };
      },
    }),
    [],
  );
  const value = useMemo<Api>(
    () => ({ ...actions, corner, owns: (key, owner) => {
        const all = claims.get(key) ?? [];
        return (all.find((o) => o.preferred) ?? all[0])?.owner === owner;
      } }),
    [actions, corner, claims],
  );
  const clear = Math.max(0, ...heights.values());
  const dismiss = (key: string, from?: Element | null) => {
    // Focus that was in it has nowhere to be once it goes.
    if (from?.contains(document.activeElement)) {
      const other = from.nextElementSibling ?? from.previousElementSibling;
      const page = document.getElementById('page');
      // A panel that covers the page makes it inert: focus goes into the panel then.
      const fallback = page?.inert ? document.querySelector<HTMLElement>('aside[aria-label="Document"] :is(button, wa-button, a[href])') : page;
      (other?.querySelector<HTMLElement>('wa-button') ?? fallback)?.focus({ preventScroll: true });
    }
    say((all) => all.filter((n) => n.key !== key));
  };
  return (
    <Context.Provider value={value}>
      {children}
      {/* Always there: a screen reader reads what is put into it. */}
      <div
        className="corner-notes"
        ref={set}
        role="status"
        style={clear ? { marginBottom: clear + 8 } : undefined}
      >
        {said.map((note) => (
          <Notice key={note.key} id={note.key} text={note.text} lasts={DONE_MS} onEnd={() => dismiss(note.key)}>
            <wa-button size="small" appearance="plain" onClick={(e) => dismiss(note.key, (e.currentTarget as Element).parentElement)}>
              Dismiss
            </wa-button>
          </Notice>
        ))}
      </div>
    </Context.Provider>
  );
}
