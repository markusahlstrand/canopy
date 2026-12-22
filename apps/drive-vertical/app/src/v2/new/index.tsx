import { useEffect, useRef, useState } from 'react';
import { CalendarPlus, Camera, ContactRound, FolderPlus, ListPlus, Plus, Upload, X, type LucideIcon } from 'lucide-react';
import type WaDropdown from '@awesome.me/webawesome/dist/components/dropdown/dropdown.js';
import type WaButton from '@awesome.me/webawesome/dist/components/button/button.js';
import type { Space } from '../data';
import { navigate, readLocation } from '../route';
import { url } from '../documents/links';
import { ask, useFolder } from './target';
import './style.css';

type Kind = 'folder' | 'upload' | 'photo' | 'event' | 'task' | 'contact';
type Item = { kind: Kind; label: string; Icon: LucideIcon; disabled?: boolean };
type Waiting = { files: File[] } | { folder: true };

/** The space last opened in Documents is the likely one. */
const likely = (spaces: Space[], left?: string) => {
  const slug = left && readLocation(left).query.get('space');
  return spaces.find((s) => s.site.slug === slug) ?? spaces[0];
};

/**
 * What New offers, and what it does. In a folder, files and folders go there, and only what may be
 * done there is offered. Anywhere else it asks for the space first.
 */
function useNew(spaces: Space[], documents?: string) {
  const folder = useFolder();
  const [waiting, wait] = useState<Waiting | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const none = !spaces.length;
  const items: Item[] = [
    ...(!folder || !folder.ready || folder.newFolder ? [{ kind: 'folder', label: 'New folder', Icon: FolderPlus, disabled: none || folder?.ready === false } as const] : []),
    ...(!folder || !folder.ready || folder.upload ? [{ kind: 'upload', label: 'Upload files', Icon: Upload, disabled: none || folder?.ready === false } as const] : []),
    { kind: 'event', label: 'Event', Icon: CalendarPlus, disabled: none },
    { kind: 'task', label: 'Task', Icon: ListPlus, disabled: none },
    { kind: 'contact', label: 'Contact', Icon: ContactRound, disabled: none },
  ];
  function give(what: Waiting) {
    const only = spaces.length === 1 ? spaces[0] : undefined;
    if (only) go(only, what);
    else wait(what);
  }
  function go(space: Space, what: Waiting) {
    wait(null);
    ask({ space: space.site.slug, ...what });
    navigate(url(space));
  }
  const files = (input: HTMLInputElement) => {
    const chosen = Array.from(input.files ?? []);
    input.value = '';
    if (!chosen.length) return;
    if (folder?.send) folder.send(chosen);
    else give({ files: chosen });
  };
  function choose(kind: Kind, trigger: HTMLElement | null) {
    if (kind === 'folder') return folder ? folder.newFolder?.(trigger) : give({ folder: true });
    if (kind === 'upload') return folder ? folder.upload?.() : picker.current?.click();
    if (kind === 'photo') return camera.current?.click();
    const here = readLocation();
    if (kind === 'task') return navigate('/v2/tasks?new=1');
    if (kind === 'contact') return navigate('/v2/contacts?new=1');
    // On a day already in view, unless it is a whole year.
    const at = here.section === 'calendar' && here.path.length && here.path[0] !== 'year' ? '/' + here.path.join('/') : '';
    navigate('/v2/calendar' + at + '?new=1');
  }
  const parts = (
    <>
      <input hidden ref={picker} type="file" multiple aria-label="Choose files" onChange={(e) => files(e.target)} />
      <input hidden ref={camera} type="file" accept="image/*" capture="environment" aria-label="Take a photo" onChange={(e) => files(e.target)} />
      {waiting && <Where what={waiting} spaces={spaces} start={likely(spaces, documents)} onClose={() => wait(null)} onChoose={(space) => go(space, waiting)} />}
    </>
  );
  return { items, choose, parts, folder };
}

type Props = { spaces: Space[]; /** The address Documents was left at. */ documents?: string };

/** The button at the top of the sidebar. */
export function NewButton({ spaces, documents }: Props) {
  const { items, choose, parts, folder } = useNew(spaces, documents);
  const menu = useRef<WaDropdown>(null);
  const trigger = useRef<WaButton>(null);
  const latest = useRef(choose);
  latest.current = choose;
  useEffect(() => {
    const element = menu.current!;
    const select = (event: Event) => latest.current((event as CustomEvent<{ item: { value?: string } }>).detail.item.value as Kind, trigger.current);
    element.addEventListener('wa-select', select);
    return () => element.removeEventListener('wa-select', select);
  }, []);
  return (
    <div slot="new" className="new-button">
      <wa-dropdown ref={(e) => void (menu.current = e)} placement="bottom-start">
        <wa-button slot="trigger" ref={(e) => void (trigger.current = e)} variant="brand" title="New">
          <Plus size={18} aria-hidden />
          <span className="label">New</span>
        </wa-button>
        {folder && <div className="menu-label">In {folder.name}</div>}
        {items.map(({ kind, label, Icon, disabled }) => (
          <wa-dropdown-item key={kind} value={kind} disabled={disabled || undefined} data-group={kind === 'event' ? '' : undefined}>
            <span slot="icon">
              <Icon size={17} aria-hidden />
            </span>
            {label}
          </wa-dropdown-item>
        ))}
      </wa-dropdown>
      {parts}
    </div>
  );
}

/** Whether the page is being read downwards: what floats over it is then in the way. */
function useScrollingDown() {
  const [down, set] = useState(false);
  useEffect(() => {
    let last = scrollY;
    const onScroll = () => {
      // Small movements are a thumb at rest, or a page settling.
      if (Math.abs(scrollY - last) < 12) return;
      set(scrollY > last && scrollY > 80);
      last = scrollY;
    };
    addEventListener('scroll', onScroll, { passive: true });
    return () => removeEventListener('scroll', onScroll);
  }, []);
  return down;
}

/** The same on a phone: a button above the tabs, and a sheet with room for a thumb. */
export function NewSheet({ spaces, documents }: Props) {
  const { items, choose, parts, folder } = useNew(spaces, documents);
  const [open, setOpen] = useState(false);
  const away = useScrollingDown();
  const sheet = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) sheet.current?.showModal();
  }, [open]);
  const close = () => {
    sheet.current?.close();
    setOpen(false);
  };
  const upload = items.find((i) => i.kind === 'upload');
  const all: Item[] = upload ? [{ ...upload, kind: 'photo', label: 'Photo', Icon: Camera }, ...items] : items;
  return (
    <div slot="add">
      <button ref={button} type="button" className="new-fab" data-away={away || undefined} aria-label="New" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Plus size={26} aria-hidden />
      </button>
      {open && (
        <dialog
          ref={sheet}
          className="new-sheet"
          aria-labelledby="new-title"
          onClose={close}
          onClick={(e) => e.target === e.currentTarget && close()}
        >
          <header>
            <h2 id="new-title">New</h2>
            <button type="button" className="icon" aria-label="Close" onClick={close}>
              <X size={21} aria-hidden />
            </button>
          </header>
          {folder && <p className="muted">Files and folders go in {folder.name}.</p>}
          <ul>
            {all.map(({ kind, label, Icon, disabled }) => (
              <li key={kind}>
                <button
                  type="button"
                  disabled={disabled}
                  data-kind={kind}
                  onClick={() => {
                    // Closed first: what opens next has to be on top, and focus goes back there after it.
                    close();
                    choose(kind, button.current);
                  }}
                >
                  <Icon size={25} strokeWidth={1.7} aria-hidden />
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </dialog>
      )}
      {parts}
    </div>
  );
}

/** Which space, asked only where the page does not already say. */
function Where({ what, spaces, start, onClose, onChoose }: { what: Waiting; spaces: Space[]; start?: Space; onClose: () => void; onChoose: (space: Space) => void }) {
  const [slug, setSlug] = useState(start?.site.slug ?? '');
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => box.current?.showModal(), []);
  const space = spaces.find((s) => s.site.slug === slug);
  const count = 'files' in what ? what.files.length : 0;
  return (
    <dialog ref={box} className="small" aria-labelledby="where-title" onClose={onClose}>
      <h2 id="where-title">{count ? `Upload ${count === 1 ? 'one file' : count + ' files'}` : 'New folder'}</h2>
      <wa-select label="Space" value={slug} onChange={(e) => setSlug((e.currentTarget as unknown as HTMLSelectElement).value)}>
        {spaces.map((s) => (
          <wa-option key={s.site.slug} value={s.site.slug}>
            {s.site.name}
          </wa-option>
        ))}
      </wa-select>
      {count > 0 && <small>At the top of the space. To choose a folder, open it first.</small>}
      <div className="dialog-actions">
        <wa-button onClick={onClose}>Cancel</wa-button>
        <wa-button variant="brand" disabled={!space} onClick={() => space && onChoose(space)}>
          {count ? 'Upload' : 'Continue'}
        </wa-button>
      </div>
    </dialog>
  );
}
