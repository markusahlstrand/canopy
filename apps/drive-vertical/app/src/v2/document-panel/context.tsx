import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { predicateById, type GraphClaim } from '@canopy/scope-drive/spec/model';
import type { Space } from '../data';
import { setAddress, useLocation, readLocation } from '../route';
import { url } from '../documents/links';
import { linkKey, readTarget, sameTarget, withTarget, type DocTarget } from './address';

/** A document a fact or a suggestion came from. The name and quote are shown, never put in the address. */
export type DocSource = DocTarget & { name?: string; quote?: string };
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
  close: () => void;
};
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
export function DocPanelProvider({ spaces, children }: { spaces: Space[]; children: ReactNode }) {
  const { query } = useLocation();
  const target = useMemo(() => readTarget(query), [query.toString()]);
  const [among, setAmong] = useState<DocSource[]>([]);
  const opener = useRef<{ element: HTMLElement | null; key: string }>({ element: null, key: '' });
  const key = target && linkKey(target);

  const open = useCallback<Panel['open']>((source, set, from) => {
    const opened = !!readTarget(readLocation().query);
    opener.current = opened && !from ? opener.current : { element: from ?? null, key: linkKey(source) };
    setAmong(set ?? [source]);
    const next = withTarget(here(), source);
    if (next !== here()) setAddress(next, opened, opened ? history.state : { [arrived]: true });
  }, []);
  const close = useCallback(() => {
    // An entry this panel made is stepped back out of, so Back is not left with a panel that is gone.
    if (history.state?.[arrived]) history.back();
    else setAddress(withTarget(here(), null), true);
  }, []);

  // Closing by any means (the button, Back, Escape) ends with focus where the person was.
  const was = useRef<string | null>(null);
  useEffect(() => {
    if (was.current && !key) {
      setAmong([]);
      const { element, key: wanted } = opener.current;
      const link = element?.isConnected
        ? element
        : Array.from(document.querySelectorAll<HTMLElement>('[data-doc-link]')).find((e) => e.dataset.docLink === wanted);
      requestAnimationFrame(() => link?.focus({ preventScroll: true }));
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
    return { spaces, target, sources, current: sources.find((s) => sameTarget(s, target)), open, close };
  }, [spaces, target, among, open, close]);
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
  children,
}: {
  space: Space;
  source: DocSourceIn;
  sources?: DocSourceIn[];
  children: ReactNode;
}) {
  const panel = useDocPanel();
  const slug = space.site.slug;
  return (
    <a
      href={url(space, 'file', source.fileId)}
      data-doc-link={linkKey({ space: slug, fileId: source.fileId })}
      onClick={(e) => {
        if (!panel || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        panel.open({ ...source, space: slug }, sources?.map((s) => ({ ...s, space: slug })), e.currentTarget);
      }}
    >
      {children}
    </a>
  );
}
