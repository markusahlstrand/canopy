import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, FolderInput, FolderPlus, MoreHorizontal, Pencil, Trash2, Upload as UploadIcon, Users } from 'lucide-react';
import { DELETE_CONFIRMED } from '@canopy/scope-drive/spec/model';
import { ROOT_FOLDER_ID as root, versionContentUrl } from '../../api';
import { reads, useRead, type Space } from '../data';
import { Confirm, ReadError, SidePanel } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Pages } from './pages';
import { useWrite } from './write';
import { readLocation } from '../route';
import { readTarget } from '../document-panel/address';
import { useDocPanel } from '../document-panel/context';
import { Menu, type MenuItem } from './menu';
import { AccessPanel } from './access';
import { useUploads, type Connection } from './uploads';
import { useUnsavedText } from './drafts';
import { useContents, useFolderLimit, type Contents } from './changes';
import type { Abilities } from './abilities';
import { ApiError, type DriveClient } from '../api.generated';
import { isPageOf, leave, useUndo } from './undo';

export type Item =
  | { id: string; name: string; parent_id: string; path: string }
  // The version is Canopy's copy of it: none where the content is only at the space's source.
  | { id: string; name: string; folder_id: string; current_version_id?: string | null };
export const parentOf = (item: Item) => ('folder_id' in item ? item.folder_id : item.parent_id);
const sr = (text: string) => <span className="sr-only">{text}</span>;
const icon = { size: 16, 'aria-hidden': true } as const;
/** What taking something away is called: the trash is Canopy's own, and a source has none of ours. */
export const trashLabel = (can: Abilities) => (can.elsewhere ? 'Delete' : 'Move to trash');
type Props = { space: Space; item: Item; can: Abilities };
function Destination({
  space,
  items,
  can,
  busy,
  move,
}: {
  space: Space;
  items: Item[];
  can: Abilities;
  busy: boolean;
  move: (id: string, path: string) => void;
}) {
  const [id, open] = useState(root);
  const { data, error } = useRead(space, reads.getFolder({ folderId: id }));
  const what = items.length === 1 ? items[0]!.name : `${items.length} items`;
  const limit = useFolderLimit(space, items, can, 'moved');
  return (
    <div className="editor">
      <ReadError name="Destination" space={space} error={error} />
      {data && (
        <>
          <strong>
            Move {what} to {space.site.name} / {data.path}
          </strong>
          {id !== root && (
            <wa-button disabled={busy} onClick={() => open(data.parent_id)}>
              Up one folder
            </wa-button>
          )}
          <Pages key={id} space={space} label="destinations" query={reads.listFolders({ folderId: id, limit: 30 })}>
            {(f) =>
              // Nothing goes into itself.
              items.some((item) => item.id === f.id) ? null : (
                <wa-button key={f.id} disabled={busy} onClick={() => open(f.id)}>
                  {f.name}
                </wa-button>
              )
            }
          </Pages>
          <small>Access inherited from the current folder will change to the destination’s access.</small>
          {limit.note}
          <wa-button
            variant="brand"
            disabled={busy || limit.stop || items.every((item) => parentOf(item) === id) || !data.canWrite || !!error}
            onClick={() => move(id, data.path)}
          >
            Move here
          </wa-button>
        </>
      )}
    </div>
  );
}
/** A dialog does not close while its write is on its way: its answer, good or bad, belongs to it. */
const noop = () => {};
export type Mode = '' | 'new' | 'rename' | 'move' | 'trash' | 'bin' | 'access';
/** Which dialog is open, and the button that opened it, so focus can go back there when it closes. */
export function useDialog() {
  const [mode, set] = useState<Mode>('');
  const from = useRef<HTMLElement | null>(null);
  const back = useRef<HTMLElement | null>(null);
  // Once the dialog has left the page; while it is open the button is out of reach.
  useEffect(() => {
    if (mode) return;
    back.current?.focus();
    back.current = null;
  }, [mode]);
  return {
    mode,
    open(next: Mode, trigger: HTMLElement | null) {
      from.current = trigger;
      set(next);
    },
    /** `true`: focus has somewhere else to be. */
    close(elsewhere?: unknown) {
      back.current = elsewhere === true ? null : from.current;
      set('');
    },
  };
}
/** One name, typed and saved. `save` may ask for the same name again: nothing here says it must be new. */
export function Name({
  space,
  title,
  where,
  label,
  initial,
  confirm,
  note,
  stop = false,
  save,
  close,
}: {
  space: Space;
  title: string;
  where: string;
  label: string;
  initial: string;
  confirm: string;
  note?: ReactNode;
  stop?: boolean;
  save: (client: DriveClient, name: string) => Promise<unknown>;
  close: () => void;
}) {
  const [text, set] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const { run, busy, status } = useWrite(space);
  useLeaveWarning(text.trim() !== initial);
  // The dialog opens after this mounts, so focus waits for it.
  useEffect(() => {
    const t = setTimeout(() => input.current?.select(), 0);
    return () => clearTimeout(t);
  }, []);
  function submit() {
    const name = text.trim();
    if (!name || busy || stop) return;
    void run([title, name], (c) => save(c, name), close);
  }
  return (
    <SidePanel title={title} onClose={busy ? noop : close}>
      <small>{where}</small>
      <form
        className="editor"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label>
          {label}
          <input ref={input} disabled={busy} value={text} onChange={(e) => set(e.target.value)} />
        </label>
        {note}
        <wa-button variant="brand" disabled={busy || stop || !text.trim()} onClick={submit}>
          {confirm}
        </wa-button>
      </form>
      {status}
    </SidePanel>
  );
}
function Rename({ space, item, can, close }: Props & { close: () => void }) {
  const file = 'folder_id' in item;
  const limit = useFolderLimit(space, [item], can, 'renamed');
  return (
    <Name
      space={space}
      title={file ? 'Rename file' : 'Rename folder'}
      where={`${space.site.name} / ${file ? item.name : item.path}`}
      label="Name"
      initial={item.name}
      confirm="Save name"
      note={limit.note}
      stop={limit.stop}
      save={(c, name) => (file ? c.renameFile({ fileId: item.id, name }) : c.renameFolder({ folderId: item.id, name }))}
      close={close}
    />
  );
}
function Move({ space, item, can, close }: Props & { close: () => void }) {
  const file = 'folder_id' in item;
  const { run, busy, status } = useWrite(space);
  return (
    <SidePanel title={file ? 'Move file' : 'Move folder'} onClose={busy ? noop : close}>
      <Destination
        space={space}
        items={[item]}
        can={can}
        busy={busy}
        move={(target) =>
          run(
            ['Move', target],
            (c) =>
              file ? c.moveFile({ fileId: item.id, folderId: target }) : c.moveFolder({ folderId: item.id, parentId: target }),
            close,
          )
        }
      />
      {status}
    </SidePanel>
  );
}
function Trash({ space, item, close }: Omit<Props, 'can'> & { close: () => void }) {
  const { run, busy, status } = useWrite(space);
  const panel = useDocPanel();
  if (!('folder_id' in item)) return null;
  return (
    <Confirm
      title="Move to trash"
      confirm="Move to trash"
      onClose={busy ? noop : close}
      onConfirm={() =>
        !busy &&
        run(
          'Trash',
          (c) => c.trashFile({ fileId: item.id }),
          () => {
            leave(space, item);
            close();
            // Read now, not when this was drawn: Back may have closed the panel while the write was out.
            const shown = readTarget(readLocation().query);
            if (shown?.space === space.site.slug && shown.fileId === item.id) panel?.close(true);
          },
        )
      }
    >
      <p>
        Move {item.name} to trash? It can be restored from View trash in {space.site.name}.
      </p>
      {status}
    </Confirm>
  );
}
type Bulk = { space: Space; items: Item[]; close: () => void };
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/**
 * Before files and folders are deleted at the space's source: that it is for good, what goes with a folder,
 * and what Canopy's trash keeps, which is only what Canopy holds a copy of.
 */
export function Delete({
  space,
  items,
  busy = false,
  status,
  note,
  attempt = 0,
  close,
  confirm,
}: Bulk & {
  busy?: boolean;
  status?: ReactNode;
  note?: ReactNode;
  /** Another number counts again. */
  attempt?: number;
  /** With what each folder held when the person said yes, by its id. */
  confirm: (seen: Seen) => void;
}) {
  const folders = items.filter((item) => !('folder_id' in item));
  // A file without a version was never copied here, so it need not be asked about.
  const asked = items.filter((item) => 'folder_id' in item && item.current_version_id);
  const { counting, data, error } = useContents(
    space,
    folders.map((folder) => folder.id),
    asked.map((file) => file.id),
    attempt,
  );
  // Folders the storage has never had: nothing is asked of it.
  const here = !!data?.length && folders.length === items.length && data.every((held) => held.here && !held.files);
  const held = data?.slice(0, folders.length) ?? [];
  const sum = (key: 'files' | 'folders' | 'copies') => held.reduce((total, folder) => total + folder[key], 0);
  const inside = [sum('files') && count(sum('files'), 'file'), sum('folders') && count(sum('folders'), 'folder')].filter(Boolean);
  const files = items.length - folders.length + sum('files');
  const copies = (data ?? []).reduce((total, { copies }) => total + copies, 0);
  const one = items.length === 1;
  const what = one ? `“${items[0]!.name}”` : count(items.length, 'item');
  return (
    <Confirm
      title={`Delete ${what}`}
      confirm={here ? 'Delete' : 'Delete from the storage'}
      disabled={busy || !data}
      onClose={busy ? noop : close}
      onConfirm={() => !busy && data && confirm(new Map(folders.map((folder, i) => [folder.id, data[i]!.seen])))}
    >
      {here ? (
        <p>
          Delete {what}? {one ? 'It is' : 'They are'} empty, and only in Canopy: the storage {space.site.name} is connected to
          has not got {one ? 'it' : 'them'}.
        </p>
      ) : (
      <p>
        Delete {what} from the storage {space.site.name} is connected to?{' '}
        {inside.length > 0 &&
          `${folders.length === 1 ? (one ? 'It holds' : 'The folder holds') : 'The folders hold'} ${inside.join(' and ')}, deleted with ${folders.length === 1 ? 'it' : 'them'}. `}
        {one ? 'It is' : 'They are'} removed there, and can’t be restored from Canopy’s trash.
      </p>
      )}
      {note && <p>{note}</p>}
      {counting && folders.length > 0 && <p role="status">Counting what is in {folders.length === 1 ? 'the folder' : 'the folders'}…</p>}
      {error && <p role="alert">{error}</p>}
      {data && files > 0 && (
        <p>
          {copies === 0
            ? 'Canopy holds no copy, so nothing is kept.'
            : copies === files
              ? `Canopy’s own ${files === 1 ? 'copy goes' : 'copies go'} to the trash, where you can download ${files === 1 ? 'it' : 'them'} for at least 30 days.`
              : `Canopy holds a copy of ${copies} of the ${files} files. ${copies === 1 ? 'It goes' : 'Those go'} to the trash, where you can download ${copies === 1 ? 'it' : 'them'} for at least 30 days. Nothing is kept of the rest.`}
        </p>
      )}
      {status}
    </Confirm>
  );
}
type Seen = ReadonlyMap<string, Contents['seen']>;
/** Only after {@link Delete} has asked: this is the person's yes, to what it showed. */
export const deleteForGood = (client: DriveClient, item: Item, seen: Seen) =>
  'folder_id' in item
    ? client.trashFile({ fileId: item.id, confirm: DELETE_CONFIRMED })
    : client.deleteFolder({ folderId: item.id, confirm: DELETE_CONFIRMED, seen: seen.get(item.id) });
function DeleteOne({ space, item, note, close }: Omit<Props, 'can'> & { note?: ReactNode; close: () => void }) {
  const { run, busy, status } = useWrite(space);
  const unsaved = useUnsavedText(space, item.id).texts.length > 0;
  const [attempt, again] = useState(0);
  return (
    <Delete
      space={space}
      items={[item]}
      busy={busy}
      status={status}
      note={note}
      attempt={attempt}
      close={close}
      confirm={(seen) =>
        void run(
          ['Delete', ...seen],
          (c) =>
            deleteForGood(c, item, seen).catch((e) => {
              // It holds something else by now: the dialog stays, and shows what.
              if (e instanceof ApiError && e.status === 412) again((n) => n + 1);
              throw e;
            }),
          () => {
            // The file's page stays while it holds text that was never saved.
            if (!unsaved) leave(space, item);
            close();
          },
        )
      }
    />
  );
}
/**
 * One file: deleted at once, with Undo. It is asked about first only where something would be lost that
 * Undo is too short a warning for: text that was never saved, or a version the storage never got.
 */
function DeleteFile({ space, item, close }: { space: Space; item: Extract<Item, { folder_id: string }>; close: (elsewhere?: boolean) => void }) {
  const { remove } = useUndo();
  const panel = useDocPanel();
  const typed = useUnsavedText(space, item.id).texts.length > 0;
  const [ask, setAsk] = useState<{ item: Item; note: string }>();
  const begun = useRef(false);
  useEffect(() => {
    if (begun.current) return;
    begun.current = true;
    const shown = panel?.target?.space === space.site.slug && panel.target.fileId === item.id;
    const confirm = async (note: string) => {
      // Whether Canopy holds a copy of it, which the dialog says: what opened this may not know.
      const file = await space.client().getFile({ fileId: item.id }).then((held) => held.file, () => item);
      setAsk({ item: file, note });
    };
    // A fact being written is held by its form alone, in the panel or on the file's own page.
    const writing = (shown && document.querySelector('.doc-panel .fact-form')) ||
      (isPageOf(space, item) && Array.from(document.querySelectorAll('#page .fact-form')).some((form) => form.getClientRects().length));
    if (typed || writing)
      return void confirm('You have written something about it that is not saved.');
    void remove(space, item).then((went) =>
      went === 'confirm' ? confirm('It has a version that never reached the storage. That one goes too.') : close(went === 'asked'),
    );
  }, []);
  return ask ? <DeleteOne space={space} item={ask.item} note={ask.note} close={close} /> : null;
}
/** Where to move a selection. The move itself is the list's: it outlives this panel and says how it went. */
export function MoveMany({ space, items, can, close, move }: Bulk & { can: Abilities; move: (id: string, path: string) => void }) {
  return (
    <SidePanel title={`Move ${items.length} items`} onClose={close}>
      <Destination space={space} items={items} can={can} busy={false} move={move} />
    </SidePanel>
  );
}
export function TrashMany({ space, items, close, trash }: Bulk & { trash: () => void }) {
  return (
    <Confirm title="Move to trash" confirm="Move to trash" onClose={close} onConfirm={trash}>
      <p>
        Move {items.length} files to trash? They can be restored from View trash in {space.site.name}.
      </p>
    </Confirm>
  );
}
/** The trash holds a file from a source under a name that leaves its own free. */
const trashedName = (file: { id: string; name: string }) => file.name.split(` (removed ${file.id})`)[0]!;
function Bin({ space, elsewhere, close }: { space: Space; elsewhere: boolean; close: () => void }) {
  const { run, busy, status } = useWrite(space);
  return (
    <SidePanel title="Trash" onClose={busy ? noop : close}>
      <small>
        {elsewhere
          ? `Canopy’s own copies of files deleted from the storage ${space.site.name} is connected to. They are not put back there: download one to keep it.`
          : `Files moved to trash in ${space.site.name}`}
      </small>
      <Pages space={space} label="trashed files" query={reads.listTrash({ limit: 30 })}>
        {(f) => (
          <div key={f.id} className="row">
            <span className="grow">{trashedName(f)}</span>
            {!elsewhere ? (
              <wa-button disabled={busy} onClick={() => run(['restore', f.id], (c) => c.restoreFile({ fileId: f.id }))}>
                Restore
              </wa-button>
            ) : (
              f.current_version_id && (
                <a href={versionContentUrl(f.id, f.current_version_id, space.site.slug)} download={trashedName(f)}>
                  <Download {...icon} /> Download{sr(' ' + trashedName(f))}
                </a>
              )
            )}
          </div>
        )}
      </Pages>
      {status}
    </SidePanel>
  );
}
export function Dialogs({ space, item, can, mode, close }: Props & { mode: Mode; close: (elsewhere?: boolean) => void }) {
  if (mode === 'new')
    return (
      <Name
        space={space}
        title="New folder"
        where={`${space.site.name} / ${'path' in item ? item.path : item.name}`}
        label="Folder name"
        initial=""
        confirm="Create folder"
        save={(c, name) => c.createFolder({ parentId: item.id, name })}
        close={close}
      />
    );
  if (mode === 'rename') return <Rename space={space} item={item} can={can} close={close} />;
  if (mode === 'move') return <Move space={space} item={item} can={can} close={close} />;
  if (mode === 'trash')
    return can.elsewhere && 'folder_id' in item ? (
      <DeleteFile space={space} item={item} close={close} />
    ) : can.elsewhere ? (
      <DeleteOne space={space} item={item} close={close} />
    ) : (
      <Trash space={space} item={item} close={close} />
    );
  if (mode === 'bin') return <Bin space={space} elsewhere={can.elsewhere} close={close} />;
  // A file has its folder's access, so that is what the panel is about.
  if (mode === 'access')
    return <AccessPanel space={space} id={'folder_id' in item ? item.folder_id : item.id} onClose={close} />;
  return null;
}

/** Rename, move and delete, each where it can be done. Not while the source is still making the last one. */
export const changeItems = (can: Abilities, file: boolean, busy: boolean): MenuItem[] => [
  ...(can.rename ? [{ value: 'rename', label: 'Rename', icon: <Pencil {...icon} />, disabled: busy }] : []),
  ...(can.move ? [{ value: 'move', label: 'Move', icon: <FolderInput {...icon} />, disabled: busy }] : []),
  ...((file ? can.trash : can.trashFolder)
    ? [{ value: 'trash', label: trashLabel(can), icon: <Trash2 {...icon} />, disabled: busy }]
    : []),
];
/** The file page's menu: rename, move and trash for a file in a space that takes writes. */
export function Actions({ space, item, can, busy }: Props & { busy: boolean }) {
  const dialog = useDialog();
  const items = changeItems(can, true, busy);
  if (!items.length) return null;
  return (
    <>
      <div className="file-actions">
        <Menu items={items} placement="bottom-start" caret onSelect={(v, t) => dialog.open(v as Mode, t)}>
          Actions
        </Menu>
      </div>
      <Dialogs space={space} item={item} can={can} mode={dialog.mode} close={dialog.close} />
    </>
  );
}
type Folder = Extract<Item, { path: string }> & { canWrite?: boolean };
/**
 * Google Drive's pattern: "New" for what goes into the folder, and a menu on the folder itself.
 * Each entry is given only where it can be done today.
 */
export function FolderTools({
  space,
  folder,
  name,
  root: isRoot,
  can,
  busy: changing,
  upload,
  mayTrash,
}: {
  space: Space;
  folder: Folder;
  name: string;
  root: boolean;
  can: Abilities;
  /** The folder itself is being changed at its source. */
  busy: boolean;
  /** Present where files may be uploaded; the connection is the one the folder was opened with. */
  upload?: { connection: Connection };
  mayTrash: boolean;
}) {
  const dialog = useDialog();
  const { busy, send } = useUploads();
  const picker = useRef<HTMLInputElement>(null);
  const folderItems: MenuItem[] = [
    ...(isRoot ? [] : changeItems(can, false, changing)),
    { value: 'access', label: 'Who has access?', icon: <Users {...icon} /> },
    ...(mayTrash && isRoot ? [{ value: 'bin', label: 'View trash', icon: <Trash2 {...icon} /> }] : []),
  ];
  const newItems: MenuItem[] = [
    ...(can.create ? [{ value: 'new', label: 'New folder', icon: <FolderPlus {...icon} /> }] : []),
    ...(upload ? [{ value: 'upload', label: 'Upload files', icon: <UploadIcon {...icon} />, disabled: busy }] : []),
  ];
  return (
    <>
      <Menu items={folderItems} appearance="plain" onSelect={(v, t) => dialog.open(v as Mode, t)}>
        <MoreHorizontal {...icon} />
        {sr('Actions for ' + name)}
      </Menu>
      <Menu
        className="new-menu"
        items={newItems}
        variant="brand"
        caret
        onSelect={(v, t) => (v === 'upload' ? picker.current?.click() : dialog.open(v as Mode, t))}
      >
        New
      </Menu>
      {upload && (
        <input
          hidden
          ref={picker}
          type="file"
          multiple
          aria-label="Choose files to upload"
          onChange={(e) => {
            send({ space, id: folder.id, path: folder.path, connection: upload.connection }, Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      )}
      <Dialogs space={space} item={folder} can={can} mode={dialog.mode} close={dialog.close} />
    </>
  );
}
