import { useState } from 'react';
import { ArrowLeft, Folder } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { Pages } from '../documents/pages';
import { Loading, Modal, ReadError } from '../ui';

/** Goes through a space's folders to choose one. `write`: only one that takes new files. `below`: not the top level itself. */
export function FolderPick({ space, start = root, write, below, onPick, onClose }: { space: Space; start?: string; write?: boolean; below?: boolean; onPick: (id: string, path: string) => void; onClose: () => void }) {
  const [id, open] = useState(start || root);
  const { data, error, denied } = useRead(space, reads.getFolder({ folderId: id }));
  return (
    <Modal small title={`Choose a folder in ${space.site.name}`} onClose={onClose}>
      <div className="folder-pick">
        <div className="folder-pick-at">
          {id !== root && (
            <button type="button" className="step-button" aria-label="Up one folder" title="Up one folder" onClick={() => open(data?.parent_id || root)}>
              <ArrowLeft size={18} aria-hidden />
            </button>
          )}
          <strong>{id === root ? 'Top level' : (data?.path ?? '\u00a0')}</strong>
        </div>
        <ReadError space={space} name="Folder" error={error} />
        {!data && !error && <Loading as="rows" rows={3}>Loading folders…</Loading>}
        {data && (
          <div className="folder-pick-list">
            <Pages key={id} space={space} label="folders" query={reads.listFolders({ folderId: id, limit: 50, sort: 'name' })} empty={<p className="muted">No folders in here.</p>}>
              {(folder) => (
                <button key={folder.id} type="button" onClick={() => open(folder.id)}>
                  <Folder size={18} aria-hidden />
                  <span>{folder.name}</span>
                </button>
              )}
            </Pages>
          </div>
        )}
        {write && data && !data.canWrite && <p className="muted">You can’t add files to this one.</p>}
      </div>
      <div className="dialog-actions">
        <wa-button onClick={onClose}>Cancel</wa-button>
        <wa-button variant="brand" disabled={denied || !data || (below && id === root) || (write && !data.canWrite)} onClick={() => data && onPick(id, id === root ? '' : data.path)}>
          Choose this folder
        </wa-button>
      </div>
    </Modal>
  );
}
