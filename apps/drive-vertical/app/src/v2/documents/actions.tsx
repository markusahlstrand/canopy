import { useState, useRef } from 'react';
import { ROOT_FOLDER_ID as root, uploadFile } from '../../api';
import { reads, useRead, type Space } from '../data';
import { ReadError } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Pages } from './pages';
import { useWrite } from './write';
import { navigate } from '../route';
import { url } from './index';

type Item =
  { id: string; name: string; parent_id: string; path: string } | { id: string; name: string; folder_id: string };
type Props = { space: Space; item: Item };
function Destination({ space, item, busy, move }: Props & { busy: boolean; move: (id: string) => void }) {
  const [id, open] = useState(root);
  const { data, error } = useRead(space, reads.getFolder({ folderId: id }));
  const parent = 'folder_id' in item ? item.folder_id : item.parent_id;
  return (
    <div className="editor">
      <ReadError name="Destination" space={space} error={error} />
      {data && (
        <>
          <strong>
            Move {item.name} to {space.site.name} / {data.path}
          </strong>
          {id !== root && (
            <wa-button disabled={busy} onClick={() => open(data.parent_id)}>
              Up one folder
            </wa-button>
          )}
          <Pages key={id} space={space} label="destinations" query={reads.listFolders({ folderId: id, limit: 30 })}>
            {(f) =>
              f.id === item.id ? null : (
                <wa-button key={f.id} disabled={busy} onClick={() => open(f.id)}>
                  {f.name}
                </wa-button>
              )
            }
          </Pages>
          <small>Access inherited from the current folder will change to the destination’s access.</small>
          <wa-button
            variant="brand"
            disabled={busy || id === parent || !data.canWrite || !!error}
            onClick={() => move(id)}
          >
            Move here
          </wa-button>
        </>
      )}
    </div>
  );
}
export function Actions({ space, item }: Props) {
  const [mode, show] = useState('');
  const [text, set] = useState('');
  const file = 'folder_id' in item;
  const id = item.id;
  const { run, busy, status } = useWrite(space);
  useLeaveWarning(!!mode && !!text);
  const close = () => {
    show('');
    set('');
  };
  function save() {
    const name = text.trim();
    void run(
      [mode, name],
      (c) =>
        mode === 'New folder'
          ? c.createFolder({ parentId: id, name })
          : file
            ? c.renameFile({ fileId: id, name })
            : c.renameFolder({ folderId: id, name }),
      close,
    );
  }
  return (
    <div className="panel editor">
      <div className="tools">
        {!file && (
          <wa-button
            disabled={busy}
            onClick={() => {
              set('');
              show('New folder');
            }}
          >
            New folder
          </wa-button>
        )}
        {id !== root && (
          <>
            <wa-button
              disabled={busy}
              onClick={() => {
                show('Rename');
                set(item.name);
              }}
            >
              Rename
            </wa-button>
            <wa-button disabled={busy} onClick={() => show('Move')}>
              Move
            </wa-button>
            {file && (
              <wa-button disabled={busy} onClick={() => show('Trash')}>
                Trash
              </wa-button>
            )}
          </>
        )}
        {!file && id === root && <wa-button onClick={() => show('Trash bin')}>View trash</wa-button>}
      </div>
      {status}
      {mode && (
        <>
          <strong>
            {mode} · {space.site.name} / {file ? item.name : item.path}
          </strong>
          {mode === 'Move' ? (
            <Destination
              space={space}
              item={item}
              busy={busy}
              move={(target) =>
                run(
                  [mode, target],
                  (c) =>
                    file
                      ? c.moveFile({ fileId: id, folderId: target })
                      : c.moveFolder({ folderId: id, parentId: target }),
                  close,
                )
              }
            />
          ) : mode === 'Trash' ? (
            <wa-button
              variant="danger"
              disabled={busy}
              onClick={() =>
                run(
                  mode,
                  (c) => c.trashFile({ fileId: id }),
                  () => {
                    if (file && new URLSearchParams(location.search).get('file') === id)
                      navigate(url(space, 'folder', item.folder_id));
                  },
                )
              }
            >
              Move to trash
            </wa-button>
          ) : mode === 'Trash bin' ? (
            <Pages space={space} label="trashed files" query={reads.listTrash({ limit: 30 })}>
              {(f) => (
                <div key={f.id} className="row">
                  <span className="grow">{f.name}</span>
                  <wa-button
                    disabled={busy}
                    onClick={() => run(['restore', f.id], (c) => c.restoreFile({ fileId: f.id }))}
                  >
                    Restore
                  </wa-button>
                </div>
              )}
            </Pages>
          ) : (
            <>
              <input aria-label={mode + ' name'} disabled={busy} value={text} onChange={(e) => set(e.target.value)} />
              <wa-button variant="brand" disabled={busy || !text.trim()} onClick={save}>
                {mode === 'Rename' ? 'Save name' : 'Create folder'}
              </wa-button>
            </>
          )}
          <wa-button disabled={busy} onClick={close}>
            Close
          </wa-button>
        </>
      )}
    </div>
  );
}

type Transfer = { file: File; state: string; error?: string };
export function Upload({ space, id, path, connected }: { space: Space; id: string; path: string; connected: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const [rows, set] = useState<Transfer[]>([]);
  const [busy, working] = useState(false);
  const lock = useRef(false),
    stop = useRef(false);
  useLeaveWarning(busy);
  async function send(files: File[]) {
    if (lock.current || !files.length) return;
    lock.current = true;
    working(true);
    stop.current = false;
    const batch = files.map((file): Transfer => ({ file, state: 'Waiting' }));
    const update = () => set(batch.map((row) => ({ ...row })));
    try {
      for (const row of batch) {
        if (stop.current) {
          row.state = 'Cancelled';
          continue;
        }
        row.state = 'Uploading';
        update();
        try {
          await uploadFile(id, row.file, space.site.slug, undefined, connected);
          row.state = connected ? 'Uploaded · check file for send status' : 'Uploaded';
          space.saved();
        } catch (e) {
          row.state = 'Failed';
          row.error = e instanceof Error ? e.message : 'Upload failed';
        }
        update();
      }
    } finally {
      update();
      lock.current = false;
      working(false);
      space.refresh();
    }
  }
  return (
    <div
      className="panel editor"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void send(Array.from(e.dataTransfer.files));
      }}
    >
      <strong>
        Upload to {space.site.name} / {path}
      </strong>
      <input
        hidden
        ref={picker}
        type="file"
        multiple
        onChange={(e) => {
          void send(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      <div className="tools">
        <wa-button disabled={busy} onClick={() => picker.current?.click()}>
          Upload files
        </wa-button>
        <small>Or drop files here · {connected ? 'New names only' : 'Matching names add versions'}</small>
      </div>
      {busy && (
        <wa-button
          onClick={() => {
            stop.current = true;
          }}
        >
          Cancel waiting files
        </wa-button>
      )}
      <div aria-live="polite">
        {rows.map((r, i) => (
          <div className="row" key={i}>
            <span className="grow">
              {r.file.name} · {r.state}
            </span>
            {r.error && (
              <span role="alert">
                {r.error} {connected && 'Check the stored file before trying again.'}
              </span>
            )}
          </div>
        ))}
      </div>
      {!busy && !connected && rows.some((r) => r.error) && (
        <wa-button onClick={() => send(rows.filter((r) => r.error).map((r) => r.file))}>Retry failed uploads</wa-button>
      )}
    </div>
  );
}
