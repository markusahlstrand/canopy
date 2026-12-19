import { useEffect, useRef, useState } from 'react';
import { FolderInput, FolderPlus, MoreHorizontal, Pencil, Trash2, Upload as UploadIcon, Users } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { Confirm, ReadError, SidePanel } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Pages } from './pages';
import { useWrite } from './write';
import { navigate, readLocation } from '../route';
import { readTarget } from '../document-panel/address';
import { useDocPanel } from '../document-panel/context';
import { base, url } from './links';
import { Menu, type MenuItem } from './menu';
import { AccessPanel } from './access';
import { useUploads, type Connection } from './uploads';

export type Item =
  | { id: string; name: string; parent_id: string; path: string }
  | { id: string; name: string; folder_id: string };
export const parentOf = (item: Item) => ('folder_id' in item ? item.folder_id : item.parent_id);
type Props = { space: Space; item: Item };
function Destination({
  space,
  items,
  busy,
  move,
}: {
  space: Space;
  items: Item[];
  busy: boolean;
  move: (id: string, path: string) => void;
}) {
  const [id, open] = useState(root);
  const { data, error } = useRead(space, reads.getFolder({ folderId: id }));
  const what = items.length === 1 ? items[0]!.name : `${items.length} items`;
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
          <wa-button
            variant="brand"
            disabled={busy || items.every((item) => parentOf(item) === id) || !data.canWrite || !!error}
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
    close() {
      back.current = from.current;
      set('');
    },
  };
}
function Name({ space, item, mode, close }: Props & { mode: 'new' | 'rename'; close: () => void }) {
  const file = 'folder_id' in item;
  const initial = mode === 'new' ? '' : item.name;
  const [text, set] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const { run, busy, status } = useWrite(space);
  useLeaveWarning(text.trim() !== initial);
  // The dialog opens after this mounts, so focus waits for it.
  useEffect(() => {
    const t = setTimeout(() => input.current?.select(), 0);
    return () => clearTimeout(t);
  }, []);
  function save() {
    const name = text.trim();
    if (!name || busy) return;
    void run(
      [mode, name],
      (c) =>
        mode === 'new'
          ? c.createFolder({ parentId: item.id, name })
          : file
            ? c.renameFile({ fileId: item.id, name })
            : c.renameFolder({ folderId: item.id, name }),
      close,
    );
  }
  return (
    <SidePanel title={mode === 'new' ? 'New folder' : file ? 'Rename file' : 'Rename folder'} onClose={busy ? noop : close}>
      <small>
        {space.site.name} / {file ? item.name : item.path}
      </small>
      <form
        className="editor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          {mode === 'new' ? 'Folder name' : 'Name'}
          <input ref={input} disabled={busy} value={text} onChange={(e) => set(e.target.value)} />
        </label>
        <wa-button variant="brand" disabled={busy || !text.trim()} onClick={save}>
          {mode === 'new' ? 'Create folder' : 'Save name'}
        </wa-button>
      </form>
      {status}
    </SidePanel>
  );
}
function Move({ space, item, close }: Props & { close: () => void }) {
  const file = 'folder_id' in item;
  const { run, busy, status } = useWrite(space);
  return (
    <SidePanel title={file ? 'Move file' : 'Move folder'} onClose={busy ? noop : close}>
      <Destination
        space={space}
        items={[item]}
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
function Trash({ space, item, close }: Props & { close: () => void }) {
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
            const params = new URLSearchParams(location.search);
            if (location.pathname === base && params.get('space') === space.site.slug && params.get('file') === item.id)
              navigate(url(space, 'folder', item.folder_id));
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
/** Where to move a selection. The move itself is the list's: it outlives this panel and says how it went. */
export function MoveMany({ space, items, close, move }: Bulk & { move: (id: string, path: string) => void }) {
  return (
    <SidePanel title={`Move ${items.length} items`} onClose={close}>
      <Destination space={space} items={items} busy={false} move={move} />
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
function Bin({ space, close }: { space: Space; close: () => void }) {
  const { run, busy, status } = useWrite(space);
  return (
    <SidePanel title="Trash" onClose={busy ? noop : close}>
      <small>Files moved to trash in {space.site.name}</small>
      <Pages space={space} label="trashed files" query={reads.listTrash({ limit: 30 })}>
        {(f) => (
          <div key={f.id} className="row">
            <span className="grow">{f.name}</span>
            <wa-button disabled={busy} onClick={() => run(['restore', f.id], (c) => c.restoreFile({ fileId: f.id }))}>
              Restore
            </wa-button>
          </div>
        )}
      </Pages>
      {status}
    </SidePanel>
  );
}
export function Dialogs({ space, item, mode, close }: Props & { mode: Mode; close: () => void }) {
  if (mode === 'new' || mode === 'rename') return <Name space={space} item={item} mode={mode} close={close} />;
  if (mode === 'move') return <Move space={space} item={item} close={close} />;
  if (mode === 'trash') return <Trash space={space} item={item} close={close} />;
  if (mode === 'bin') return <Bin space={space} close={close} />;
  // A file has its folder's access, so that is what the panel is about.
  if (mode === 'access')
    return <AccessPanel space={space} id={'folder_id' in item ? item.folder_id : item.id} onClose={close} />;
  return null;
}
const sr = (text: string) => <span className="sr-only">{text}</span>;
const icon = { size: 16, 'aria-hidden': true } as const;

/** The file page's menu: rename, move and trash for a file in a space that takes writes. */
export function Actions({ space, item }: Props) {
  const dialog = useDialog();
  const items: MenuItem[] = [
    { value: 'rename', label: 'Rename', icon: <Pencil {...icon} /> },
    { value: 'move', label: 'Move', icon: <FolderInput {...icon} /> },
    { value: 'trash', label: 'Move to trash', icon: <Trash2 {...icon} /> },
  ];
  return (
    <>
      <div className="file-actions">
        <Menu items={items} placement="bottom-start" caret onSelect={(v, t) => dialog.open(v as Mode, t)}>
          Actions
        </Menu>
      </div>
      <Dialogs space={space} item={item} mode={dialog.mode} close={dialog.close} />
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
  mayFolder,
  upload,
  mayEdit,
  mayTrash,
}: {
  space: Space;
  folder: Folder;
  name: string;
  root: boolean;
  mayFolder: boolean;
  /** Present where files may be uploaded; the connection is the one the folder was opened with. */
  upload?: { connection: Connection };
  mayEdit: boolean;
  mayTrash: boolean;
}) {
  const dialog = useDialog();
  const { busy, send } = useUploads();
  const picker = useRef<HTMLInputElement>(null);
  const folderItems: MenuItem[] = [
    ...(mayEdit && !isRoot
      ? [
          { value: 'rename', label: 'Rename', icon: <Pencil {...icon} /> },
          { value: 'move', label: 'Move', icon: <FolderInput {...icon} /> },
        ]
      : []),
    { value: 'access', label: 'Who has access?', icon: <Users {...icon} /> },
    ...(mayTrash && isRoot ? [{ value: 'bin', label: 'View trash', icon: <Trash2 {...icon} /> }] : []),
  ];
  const newItems: MenuItem[] = [
    ...(mayFolder ? [{ value: 'new', label: 'New folder', icon: <FolderPlus {...icon} /> }] : []),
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
      <Dialogs space={space} item={folder} mode={dialog.mode} close={dialog.close} />
    </>
  );
}
