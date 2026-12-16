import { useState } from 'react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { ReadError } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Pages } from './pages';
import { useWrite } from './write';
import { navigate } from '../route';
import { base, url } from './links';

type Item =
  | { id: string; name: string; parent_id: string; path: string; canWrite: boolean }
  | { id: string; name: string; folder_id: string };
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
        {!file && item.canWrite && (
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
                    const params = new URLSearchParams(location.search);
                    if (
                      file &&
                      location.pathname === base &&
                      params.get('space') === space.site.slug &&
                      params.get('file') === id
                    )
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
