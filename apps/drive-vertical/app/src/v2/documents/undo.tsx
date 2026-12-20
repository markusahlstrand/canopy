import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DELETE_UNDOABLE, UNDO_MS } from '@canopy/scope-drive/spec/model';
import { ApiError } from '../api.generated';
import { linkKey, readTarget } from '../document-panel/address';
import { useDocPanel } from '../document-panel/context';
import type { Space } from '../data';
import { navigate, readLocation } from '../route';
import type { Item } from './actions';
import { base, url } from './links';
import { Notice, useNotices } from './notices';
import { useHasUnsavedText } from './drafts';

/** How long a word about how it went stays. An error stays until it is put away. */
const SAID_MS = 4000;
/** How long a deleted file is kept off the lists from here. By then they have been read again. */
const HIDDEN_MS = UNDO_MS + 60_000;

/** How often the drive is asked for a delete whose answer is slow to come. */
const LOOK_MS = 500;

type Note = {
  key: string;
  space: Space;
  fileId: string;
  name: string;
  /** `open`: it can be undone. `said`: how it went, good or bad. */
  phase: 'open' | 'said';
  text: string;
  error?: boolean;
  /** Said while it is still being done, so it does not go yet. */
  working?: boolean;
  /** What a delete that was refused can be asked again with. */
  again?: FileItem;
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
  /** The drive says this delete is over and the file was kept: it failed, or was undone somewhere else. */
  settle: (space: Space, change: { id: string; entityId: string | null }) => void;
};
/** One delete from here. `id`: the change the drive made of it, once known. */
type Round = { change: Promise<string | undefined>; id?: string; undone?: boolean };
const UndoContext = createContext<Undo | null>(null);
export const useUndo = () => useContext(UndoContext)!;

/** Is the page on screen this file's, or this folder's, own? */
export function isPageOf(space: Space, item: Item) {
  const params = new URLSearchParams(location.search);
  return location.pathname === base && params.get('space') === space.site.slug && params.get('folder_id' in item ? 'file' : 'folder') === item.id;
}
/** A page about something that is gone, or on its way out, goes to the folder it was in. */
export function leave(space: Space, item: Item) {
  if (isPageOf(space, item)) navigate(url(space, 'folder', 'folder_id' in item ? item.folder_id : item.parent_id));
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
  /** Undos asked for and not yet sent to the drive: a reload would drop them. */
  const [keeping, setKeeping] = useState(0);
  /** Per file: the change the drive made of it, once it has answered. Another one for another delete. */
  const asked = useRef(new Map<string, Round>());
  const { corner } = useNotices();
  const hasText = useHasUnsavedText();
  const region = useRef(corner);
  region.current = corner;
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
      if (all.has(key) === on) return all;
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

  const said = ({ space, key, fileId, name }: Pick<Note, 'space' | 'key' | 'fileId' | 'name'>, text: string, error = false, again?: FileItem) => {
    put({ key, space, fileId, name, phase: 'said', text, error, again });
  };

  const remove: Undo['remove'] = async (space, file) => {
    const key = linkKey({ space: space.site.slug, fileId: file.id });
    const rows = links();
    const at = rows.findIndex((link) => link.dataset.docLink === key);
    const next = (at < 0 ? undefined : (rows[at + 1] ?? rows[at - 1]))?.dataset.docLink;
    let answer: (change: string | undefined) => void = () => {};
    const round: Round = { change: new Promise((done) => (answer = done)) };
    const about = { space, key, fileId: file.id, name: file.name };
    asked.current.set(key, round);
    const current = () => asked.current.get(key) === round;
    hide(key, true);
    put({ ...about, phase: 'open', text: `“${file.name}” is being deleted from the storage.` });
    const started = Date.now();
    try {
      const { change } = await space.client(crypto.randomUUID()).trashFile({ fileId: file.id, confirm: DELETE_UNDOABLE });
      round.id = change?.id;
      answer(change?.id);
      // Undone before this was heard: the file is back, and that has been said.
      if (round.undone) return 'asked';
    } catch (e) {
      answer(undefined);
      if (round.undone) return 'asked';
      hide(key, false);
      space.refresh();
      if (e instanceof ApiError && e.status === 412) {
        drop(key);
        return 'confirm';
      }
      // Only a refusal says that nothing was done. Without one, the drive may have got it.
      const refused = e instanceof ApiError && e.status < 500;
      said(about, refused ? `“${file.name}” was not deleted. ${e.message}` : `Canopy did not answer, so “${file.name}” may still be deleted. Look whether it is still here.`, true, refused ? file : undefined);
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

  /**
   * The change to undo. The answer to the delete says which it is, but that may be slower than the time
   * there is, so the drive is asked for it as well.
   */
  async function changeOf({ space, fileId }: Note, round: Round | undefined) {
    while (round) {
      const answered = await Promise.race([round.change.then((id) => ({ id })), new Promise<null>((done) => later(LOOK_MS, () => done(null)))]);
      if (answered?.id) return answered.id;
      const found = await space.client().sourceChanges({}).then(
        ({ changes }) => changes.find((change) => change.entityId === fileId && change.op === 'delete' && change.undo)?.id,
        () => undefined,
      );
      if (found || answered) return found;
    }
  }
  async function undo(note: Note) {
    setKeeping((n) => n + 1);
    try {
      await keep(note);
    } finally {
      setKeeping((n) => n - 1);
    }
  }
  async function keep(note: Note) {
    const { key, space, name } = note;
    const round = asked.current.get(key);
    setNotes((all) => all.map((n) => (n.key === key ? { ...n, phase: 'said', text: `Keeping “${name}”…`, working: true } : n)));
    const change = await changeOf(note, round);
    // The delete itself failed, and that has been said.
    if (!change) return;
    try {
      await space.client(crypto.randomUUID()).answerSourceChange({ changeId: change, answer: 'dismiss' });
    } catch (e) {
      space.refresh();
      const why = e instanceof ApiError && e.message ? e.message : 'Canopy did not answer, so it may still be deleted.';
      return said(note, `“${name}” could not be kept. ${why}`, true);
    }
    round!.undone = true;
    hide(key, false);
    space.saved();
    space.refresh();
    said(note, `“${name}” was kept. Nothing was deleted.`);
    void backToRow(key);
  }
  async function backToRow(key: string) {
    // Its row comes back with the next read. Focus goes there, unless the person has gone somewhere else.
    for (let n = 0; n < 20; n++) {
      await new Promise((done) => later(100, () => done(null)));
      if (document.activeElement && document.activeElement !== document.body && !holdsFocus(key)) return;
      if (links().some((link) => link.dataset.docLink === key)) return focusRow(key);
    }
  }

  const settle = useCallback<Undo['settle']>((space, change) => {
    const key = linkKey({ space: space.site.slug, fileId: change.entityId! });
    // Another delete of the same file is not this one.
    if (asked.current.get(key)?.id !== change.id) return;
    hide(key, false);
    drop(key, 'open');
  }, []);

  const value = useMemo<Undo>(() => {
    const keyOf = (space: Space, fileId: string) => linkKey({ space: space.site.slug, fileId });
    return {
      hidden: (space, id) => hidden.has(keyOf(space, id)),
      shown: (space, id) => notes.some((n) => n.phase === 'open' && n.key === keyOf(space, id)),
      remove,
      settle,
    };
  }, [hidden, notes, panel]);
  return (
    <UndoContext.Provider value={value}>
      {children}
      {/* An Undo asked for and not yet sent: a reload for a new version would drop it. */}
      {corner && keeping > 0 && createPortal(<span className="sr-only" data-holds-reload />, corner)}
      {corner &&
        createPortal(
          notes.map((note) => (
            <Notice
              key={note.key}
              id={note.key}
              error={note.error}
              holds={note.phase === 'open'}
              text={note.text}
              // The Undo ends when the drive's time does; only what is said afterwards waits for a pointer.
              lasts={note.phase === 'said' && !note.error && !note.working ? SAID_MS : undefined}
              onEnd={() => drop(note.key, 'said')}
            >
              {note.phase === 'open' ? (
                <wa-button size="small" variant="brand" onClick={() => void undo(note)}>
                  Undo<span className="sr-only"> deleting {note.name}</span>
                </wa-button>
              ) : (
                note.error && (
                  <>
                    {note.again && (
                      <wa-button
                        size="small"
                        variant="brand"
                        onClick={() => {
                          const file = note.again!;
                          // Asked as when it was first deleted: text that was never saved, or a fact being written, is asked about.
                          const visible = (selector: string) => Array.from(document.querySelectorAll(selector)).some((form) => form.getClientRects().length);
                          const shown = panel?.target?.space === note.space.site.slug && panel.target.fileId === file.id;
                          const writing = (shown && visible('.doc-panel .fact-form')) || (isPageOf(note.space, file) && visible('#page .fact-form'));
                          if (hasText(note.space, file.id) || writing)
                            return said(note, `“${file.name}” has text that is not saved. Open it and delete it from there, where you are asked first.`, true);
                          drop(note.key);
                          void remove(note.space, file).then((went) => {
                            if (went === 'confirm')
                              said(note, `“${file.name}” has a version that never reached the storage. Open it and delete it from there, where you are asked first.`, true);
                          });
                        }}
                      >
                        Try again
                      </wa-button>
                    )}
                    <wa-button size="small" appearance="plain" onClick={() => drop(note.key)}>
                      Dismiss
                    </wa-button>
                  </>
                )
              )}
            </Notice>
          )),
          corner,
        )}
    </UndoContext.Provider>
  );
}
