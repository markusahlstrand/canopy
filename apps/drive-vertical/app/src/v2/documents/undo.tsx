import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DELETE_UNDOABLE, UNDO_MS } from '@canopy/scope-drive/spec/model';
import { ApiError } from '../api.generated';
import { linkKey, readTarget } from '../document-panel/address';
import { useDocPanel } from '../document-panel/context';
import type { Space } from '../data';
import { navigate, readLocation } from '../route';
import type { Item } from './actions';
import { base, url } from './links';
import './undo.css';

/** How long a word about how it went stays. An error stays until it is put away. */
const SAID_MS = 4000;
/** How long a deleted file is kept off the lists from here. By then they have been read again. */
const HIDDEN_MS = UNDO_MS + 60_000;

type Note = {
  key: string;
  space: Space;
  name: string;
  /** `open`: it can be undone. `said`: how it went, good or bad. */
  phase: 'open' | 'said';
  text: string;
  error?: boolean;
};
type FileItem = Extract<Item, { folder_id: string }>;
type Undo = {
  /** Deleted from here a moment ago, so no list shows it. */
  hidden: (space: Space, fileId: string) => boolean;
  /** Its message, with Undo, is on the screen. */
  shown: (space: Space, fileId: string) => boolean;
  /**
   * Delete a file at the space's source, with Undo. `confirm`: it has something the storage never got,
   * so nothing was done and a person has to be asked first.
   */
  remove: (space: Space, file: FileItem) => Promise<'asked' | 'confirm' | 'failed'>;
};
const UndoContext = createContext<Undo | null>(null);
export const useUndo = () => useContext(UndoContext)!;

/** A page about something that is gone, or on its way out, goes to the folder it was in. */
export function leave(space: Space, item: Item) {
  const params = new URLSearchParams(location.search);
  const file = 'folder_id' in item;
  if (location.pathname === base && params.get('space') === space.site.slug && params.get(file ? 'file' : 'folder') === item.id)
    navigate(url(space, 'folder', file ? item.folder_id : item.parent_id));
}
const links = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-doc-link]'))
    .filter((link) => link.getClientRects().length)
    // By where they are on screen: the table keeps its cells in the order it made them.
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

/**
 * One file deleted in a connected space: it leaves the list at once, and a message offers Undo.
 *
 * The wait is the drive's, not this page's. It asks the storage nothing for that time, so closing the
 * page neither hurries the delete nor loses it. All that is here is the message, above every section,
 * because the page or panel the file was deleted from goes away.
 */
export function UndoDeletes({ children }: { children: ReactNode }) {
  const panel = useDocPanel();
  const [notes, setNotes] = useState<Note[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  /** Per file: the change the drive made of it, once it has answered. Another one for another delete. */
  const asked = useRef(new Map<string, { change: Promise<string | undefined> }>());
  const region = useRef<HTMLDivElement>(null);
  const timers = useRef(new Set<number>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (ms: number, run: () => void) => {
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  };
  const put = (note: Note) => setNotes((all) => [...all.filter((n) => n.key !== note.key), note]);
  const drop = useCallback((key: string, only?: Note['phase']) => {
    setNotes((all) => all.filter((n) => n.key !== key || (only && n.phase !== only)));
  }, []);
  const hide = (key: string, on: boolean) =>
    setHidden((all) => {
      const next = new Set(all);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  // Compared, not selected: a key holds a character no selector can.
  const noteOf = (key: string) => Array.from(region.current?.children ?? []).find((el) => (el as HTMLElement).dataset.note === key);
  const focusNote = (key: string) => noteOf(key)?.querySelector<HTMLElement>('wa-button')?.focus();
  /** Focus that was in a message has nowhere to be once it goes. */
  const holdsFocus = (key: string) => !!noteOf(key)?.contains(document.activeElement);
  const focusRow = (key: string | undefined) => {
    const row = key && links().find((link) => link.dataset.docLink === key);
    (row || document.getElementById('page'))?.focus({ preventScroll: true });
  };

  const said = (space: Space, key: string, name: string, text: string, error = false) => {
    put({ key, space, name, phase: 'said', text, error });
    if (!error) later(SAID_MS, () => setNotes((all) => all.filter((n) => n.key !== key || n.text !== text)));
  };

  const remove: Undo['remove'] = async (space, file) => {
    const key = linkKey({ space: space.site.slug, fileId: file.id });
    const rows = links();
    const at = rows.findIndex((link) => link.dataset.docLink === key);
    const next = (at < 0 ? undefined : (rows[at + 1] ?? rows[at - 1]))?.dataset.docLink;
    let answer: (change: string | undefined) => void = () => {};
    const round = { change: new Promise<string | undefined>((done) => (answer = done)) };
    asked.current.set(key, round);
    const current = () => asked.current.get(key) === round;
    hide(key, true);
    put({ key, space, name: file.name, phase: 'open', text: `“${file.name}” is being deleted from the storage.` });
    const started = Date.now();
    try {
      const { change } = await space.client(crypto.randomUUID()).trashFile({ fileId: file.id, confirm: DELETE_UNDOABLE });
      answer(change?.id);
    } catch (e) {
      answer(undefined);
      hide(key, false);
      space.refresh();
      if (e instanceof ApiError && e.status === 412) {
        drop(key);
        return 'confirm';
      }
      const why = e instanceof ApiError && e.message ? e.message : 'Canopy did not answer, so look whether it is still here.';
      said(space, key, file.name, `“${file.name}” was not deleted. ${why}`, true);
      return 'failed';
    }
    // Counted from before it was asked, so the offer is over here before it is at the drive.
    later(Math.max(0, UNDO_MS - (Date.now() - started)), () => {
      if (!current()) return;
      const held = holdsFocus(key);
      drop(key, 'open');
      if (held) focusRow(next);
    });
    later(HIDDEN_MS, () => current() && hide(key, false));
    leave(space, file);
    const shown = readTarget(readLocation().query);
    if (shown && linkKey(shown) === key) panel?.close('undo');
    space.saved();
    space.refresh();
    // Once what it was deleted from has left the page, and taken the focus with it.
    later(0, () => focusNote(key));
    return 'asked';
  };

  async function undo(note: Note) {
    const { key, space, name } = note;
    const about = asked.current.get(key);
    setNotes((all) => all.map((n) => (n.key === key ? { ...n, phase: 'said', text: `Keeping “${name}”…` } : n)));
    const change = await about?.change;
    // The delete itself failed, and that has been said.
    if (!change) return;
    try {
      await space.client(crypto.randomUUID()).answerSourceChange({ changeId: change, answer: 'dismiss' });
    } catch (e) {
      space.refresh();
      const why = e instanceof ApiError && e.message ? e.message : 'Canopy did not answer, so it may still be deleted.';
      return said(space, key, name, `“${name}” could not be kept. ${why}`, true);
    }
    hide(key, false);
    space.saved();
    space.refresh();
    said(space, key, name, `“${name}” was kept. Nothing was deleted.`);
    // Its row comes back with the next read. Focus goes there, unless the person has gone somewhere else.
    for (let n = 0; n < 20; n++) {
      await new Promise((done) => later(100, () => done(null)));
      if (document.activeElement && document.activeElement !== document.body && !holdsFocus(key)) return;
      if (links().some((link) => link.dataset.docLink === key)) return focusRow(key);
    }
  }

  const value = useMemo<Undo>(() => {
    const keyOf = (space: Space, fileId: string) => linkKey({ space: space.site.slug, fileId });
    return {
      hidden: (space, id) => hidden.has(keyOf(space, id)),
      shown: (space, id) => notes.some((n) => n.phase === 'open' && n.key === keyOf(space, id)),
      remove,
    };
  }, [hidden, notes, panel]);
  return (
    <UndoContext.Provider value={value}>
      {children}
      {/* Always there: a screen reader reads what is put into it. */}
      <div className="undo-notes" ref={region} role="status">
        {notes.map((note) => (
          <div key={note.key} className="undo-note" data-note={note.key} data-error={note.error || undefined} role={note.error ? 'alert' : undefined}>
            <span>{note.text}</span>
            {note.phase === 'open' ? (
              <wa-button size="small" variant="brand" onClick={() => void undo(note)}>
                Undo<span className="sr-only"> deleting {note.name}</span>
              </wa-button>
            ) : (
              note.error && (
                <wa-button size="small" onClick={() => drop(note.key)}>
                  Dismiss
                </wa-button>
              )
            )}
          </div>
        ))}
      </div>
    </UndoContext.Provider>
  );
}
