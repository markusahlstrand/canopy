import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { predicateById, type GraphClaim } from '@canopy/scope-drive/spec/model';
import type { Space } from '../data';
import { setAddress, useLocation, readLocation } from '../route';
import { mayDiscard } from '../documents/edit/state';
import { url } from '../documents/links';
import { linkKey, readTarget, sameTarget, withTarget, type DocTarget } from './address';

/** A document a fact or a suggestion came from. The name and quote are shown, never put in the address. */
export type DocSource = DocTarget & {
  name?: string;
  quote?: string;
  /** One of the files in a list, not a source of a fact: stepping is between files. */
  listed?: boolean;
};
export type DocSourceIn = Omit<DocSource, 'space'>;

/** What a fact says about where it came from, without a quote a person marked as sensitive. */
export function claimSource(claim: GraphClaim): DocSourceIn {
  return {
    fileId: claim.fileId,
    versionId: claim.versionId,
    claimId: claim.id,
    name: claim.fileName ?? undefined,
    quote: claim.quote && !predicateById(claim.predicate)?.sensitive ? claim.quote : undefined,
  };
}

type Panel = {
  spaces: Space[];
  /** The open document, read from the address. */
  target: DocTarget | null;
  /** The documents to step between, with this one among them. */
  sources: DocSource[];
  /** The open document's own entry in `sources`. */
  current?: DocSource;
  open: (source: DocSource, among?: DocSource[], from?: HTMLElement | null) => void;
  /**
   * `true`: the document is no more, so there is nothing to ask about. `'undo'`: the same, and focus goes
   * to the Undo that is offered for it.
   */
  close: (gone?: unknown) => void;
  /** A list's files, taken as the ones to step between if the open document is one of them (after a reload). */
  offer: (files: DocSource[]) => void;
  /** Beside the page, or over all of it. Narrow windows always cover the screen. */
  mode: Mode;
  setMode: (mode: Mode) => void;
};
type Mode = 'split' | 'full';
// The same choice as v1's preview, kept on this device.
const MODE_KEY = 'canopy.previewMode';
function storedMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === 'full' ? 'full' : 'split';
  } catch {
    return 'split';
  }
}
/** A half-filled fact form, and what is changed in a viewer of one's own, live in the panel only: leaving asks first. */
const mayLeave = () =>
  (!document.querySelector('.doc-panel .fact-form') || window.confirm('Discard the unfinished fact?')) &&
  mayDiscard();
const PanelContext = createContext<Panel | null>(null);
/** Null where no panel is mounted, so a link there is a plain link to the document's page. */
export const useDocPanel = () => useContext(PanelContext);

const here = () => location.pathname + location.search + location.hash;
const arrived = 'docPanel';

/**
 * Owns which document the side panel shows. The address is the truth: opening pushes an entry, so Back
 * closes; switching documents replaces it; a reload reads it again. Only the extras the address does not
 * carry (the other sources to step between, the quote, the link to give focus back to) live here.
 */
/** The file that follows this one on screen, or else the one before it. By where they are: after a re-sort the table keeps its cells in the order it made them. */
function neighbour(gone: string) {
  const shown = Array.from(document.querySelectorAll<HTMLElement>('[data-doc-link]'))
    .filter((e) => e.getClientRects().length)
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  const at = shown.findIndex((e) => e.dataset.docLink === gone);
  return [...shown.slice(at + 1), ...shown.slice(0, Math.max(at, 0)).reverse()].find((e) => e.dataset.docLink !== gone)?.dataset.docLink ?? '';
}
export function DocPanelProvider({ spaces, children }: { spaces: Space[]; children: ReactNode }) {
  const { query } = useLocation();
  const target = useMemo(() => readTarget(query), [query.toString()]);
  const [among, setAmong] = useState<DocSource[]>([]);
  const opener = useRef<{ element: HTMLElement | null; key: string }>({ element: null, key: '' });
  const held = useRef<{ element: HTMLElement; top: number } | null>(null);
  // The key of a document closed because it is no more: its own row is about to go too.
  const removed = useRef('');
  const elsewhere = useRef(false);
  const key = target && linkKey(target);

  const [mode, keepMode] = useState(storedMode);
  const setMode = useCallback((next: Mode) => {
    keepMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* storage unavailable: kept for this visit */
    }
  }, []);
  const offer = useCallback<Panel['offer']>((files) => {
    const now = readTarget(readLocation().query);
    if (now && files.some((f) => sameTarget(f, now))) setAmong(files);
  }, []);

  const open = useCallback<Panel['open']>((source, set, from) => {
    const before = readTarget(readLocation().query);
    const opened = !!before;
    // Another version or fact of the same file keeps the sections, and a form in them.
    if (before && linkKey(before) !== linkKey(source) && !mayLeave()) return;
    opener.current = opened && !from ? opener.current : { element: from ?? null, key: linkKey(source) };
    // Where the link was, so the list stays put when the panel narrows the page and something above wraps.
    if (!opened && from) held.current = { element: from, top: from.getBoundingClientRect().top };
    setAmong(set ?? [source]);
    const next = withTarget(here(), source);
    if (next !== here()) setAddress(next, opened, opened ? history.state : { [arrived]: true });
  }, []);
  const next = useRef('');
  const close = useCallback<Panel['close']>((gone) => {
    // Buttons pass their event here, so only these two mean gone.
    if (gone !== true && gone !== 'undo' && !mayLeave()) return;
    elsewhere.current = gone === 'undo';
    const shown = readTarget(readLocation().query);
    removed.current = gone === true && shown ? linkKey(shown) : '';
    // Chosen now, while the row is still drawn: a delete that is drawn at once takes it off the list before the panel has closed.
    next.current = removed.current ? neighbour(removed.current) : '';
    // An entry this panel made is stepped back out of, so Back is not left with a panel that is gone.
    if (history.state?.[arrived]) history.back();
    else setAddress(withTarget(here(), null), true);
  }, []);

  // The panel is drawn: the link that opened it goes back to where it was on screen.
  useLayoutEffect(() => {
    const kept = held.current;
    held.current = null;
    if (!key || !kept?.element.isConnected) return;
    const moved = kept.element.getBoundingClientRect().top - kept.top;
    if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
  }, [key]);

  // Closing by any means (the button, Back, Escape) ends with focus where the person was.
  const was = useRef<string | null>(null);
  useEffect(() => {
    if (was.current && !key) {
      setAmong([]);
      const { element, key: wanted } = opener.current;
      const gone = removed.current;
      removed.current = '';
      const links = () => Array.from(document.querySelectorAll<HTMLElement>('[data-doc-link]'));
      let link: HTMLElement | undefined;
      const after = next.current;
      next.current = '';
      if (gone && after && links().some((e) => e.dataset.docLink === after)) link = links().find((e) => e.dataset.docLink === after);
      else if (gone) {
        // The next one in the list that stays, or else the one before.
        // By where they are on screen: after a re-sort the table keeps its cells in the order it made them.
        const shown = links()
          .filter((e) => e.getClientRects().length)
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        const at = shown.findIndex((e) => e.dataset.docLink === gone);
        link = [...shown.slice(at + 1), ...shown.slice(0, Math.max(at, 0)).reverse()].find(
          (e) => e.dataset.docLink !== gone,
        );
        link ??= document.getElementById('page') ?? undefined;
      } else link = element?.isConnected ? element : links().find((e) => e.dataset.docLink === wanted);
      if (!elsewhere.current) requestAnimationFrame(() => link?.focus({ preventScroll: true }));
      elsewhere.current = false;
    }
    was.current = key;
  }, [key]);
  useEffect(() => {
    if (!key) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A menu, a dialog or a picker that is open takes the key first.
      const inside = (e.target as Element | null)?.closest?.('dialog, wa-dialog, wa-select, wa-dropdown, wa-popup, [role=listbox], [role=menu]');
      if (inside || document.querySelector('dialog[open], wa-dialog[open]')) return;
      e.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [key, close]);

  const value = useMemo<Panel>(() => {
    const sources = among.length ? among : target ? [target] : [];
    const current = sources.find((s) => sameTarget(s, target));
    return { spaces, target, sources, current, open, close, offer, mode, setMode };
  }, [spaces, target, among, open, close, offer, mode, setMode]);
  return <PanelContext.Provider value={value}>{children}</PanelContext.Provider>;
}

/**
 * A document's name as a link. It is a real link to the document's page, so a copied address, a middle
 * click and Ctrl/Cmd click work as ever. A plain click opens the document beside the list instead.
 * Give `sources` when the thing being read has several, to step between them in the panel.
 */
export function DocLink({
  space,
  source,
  sources,
  current,
  children,
}: {
  space: Space;
  source: DocSourceIn;
  /** In the same space, unless one says otherwise. */
  sources?: (DocSourceIn & { space?: string })[];
  /** This is the document the panel shows. */
  current?: boolean;
  children: ReactNode;
}) {
  const panel = useDocPanel();
  const slug = space.site.slug;
  return (
    <a
      href={url(space, 'file', source.fileId)}
      data-doc-link={linkKey({ space: slug, fileId: source.fileId })}
      aria-current={current || undefined}
      onClick={(e) => {
        if (!panel || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        panel.open({ ...source, space: slug }, sources?.map((s) => ({ space: slug, ...s })), e.currentTarget);
      }}
    >
      {children}
    </a>
  );
}
