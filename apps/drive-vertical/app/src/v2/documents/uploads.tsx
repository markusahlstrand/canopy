import { createContext, useContext, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { uploadFile } from '../../api';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';
import { useDocPanel } from '../document-panel/context';
import { clampPreviewWidth, usePreviewWidth } from '../../preview-resize';
type Transfer = { file: File; state: string; error?: string };
export type Connection = Awaited<ReturnType<import('../api.generated').DriveClient['getSource']>>['source'];
type Target = { space: Space; id: string; path: string; connection: Connection };
const Context = createContext<{ busy: boolean; send: (target: Target, files: File[]) => void }>({
  busy: false,
  send: () => {},
});
export const useUploads = () => useContext(Context);
export function Uploads({ visible, children }: { visible: Space[]; children: ReactNode }) {
  const [target, destination] = useState<Target>();
  const [paused, pause] = useState(false);
  const resume = useRef<(() => void) | undefined>(undefined);
  const hold = useRef(false);
  function toggle(value: boolean) {
    hold.current = value;
    pause(value);
    if (!value) resume.current?.();
  }

  const [rows, set] = useState<Transfer[]>([]);
  const [busy, working] = useState(false);
  const [collapsed, collapse] = useState(false);
  const open = !!useDocPanel()?.target;
  const [width] = usePreviewWidth();
  const lock = useRef(false),
    stop = useRef(false);
  useLeaveWarning(busy);
  async function send(to: Target, files: File[]) {
    if (lock.current || !files.length) return;
    destination(to);
    const { id, space } = to;
    const connected = !!to.connection;
    lock.current = true;
    working(true);
    stop.current = false;
    const batch = files.map((file): Transfer => ({ file, state: 'Waiting' }));
    const update = () => set(batch.map((row) => ({ ...row })));
    try {
      for (const row of batch) {
        if (hold.current)
          await new Promise<void>((resolve) => {
            resume.current = resolve;
          });
        if (stop.current) {
          row.state = 'Cancelled';
          continue;
        }
        row.state = 'Uploading';
        update();
        try {
          const client = space.client();
          const [folder, info] = await Promise.all([client.getFolder({ folderId: id }), client.getSource()]);
          if (
            !folder.canWrite ||
            info.source?.connectionId !== to.connection?.connectionId ||
            info.source?.folder !== to.connection?.folder ||
            info.source?.boundAt !== to.connection?.boundAt ||
            (info.source && !info.source.canUpload) ||
            folder.path !== to.path
          )
            throw Error('Destination changed or access refused. Reopen this folder.');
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
      toggle(false);
      space.refresh();
    }
  }

  const done = rows.filter((r) => r.state.startsWith('Uploaded')).length;
  const failed = rows.filter((r) => r.error).length;
  const summary = busy
    ? `Uploading ${Math.min(done + failed + 1, rows.length)} of ${rows.length}`
    : `${done} of ${rows.length} uploaded${failed ? ` · ${failed} failed` : ''}`;
  return (
    <Context.Provider value={{ busy, send }}>
      {target && visible.includes(target.space) && (
        <section
          className="upload-panel"
          aria-label="Uploads"
          style={open ? ({ '--doc-w': clampPreviewWidth(width) + 'px' } as CSSProperties) : undefined}
        >
          <div className="upload-head">
            <div className="grow">
              <strong role="status">{summary}</strong>
              <small>
                {target.space.site.name} / {target.path}
              </small>
            </div>
            <wa-button
              size="small"
              appearance="plain"
              aria-expanded={!collapsed}
              onClick={() => collapse(!collapsed)}
            >
              {collapsed ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
              <span className="sr-only">{collapsed ? 'Show upload details' : 'Hide upload details'}</span>
            </wa-button>
          </div>
          <div className="upload-actions">
            {busy ? (
              <>
                <wa-button size="small" onClick={() => toggle(!paused)}>
                  {paused ? 'Resume' : 'Pause after current file'}
                </wa-button>
                <wa-button
                  size="small"
                  onClick={() => {
                    stop.current = true;
                    toggle(false);
                  }}
                >
                  Cancel waiting files
                </wa-button>
              </>
            ) : (
              <>
                {!target.connection && failed > 0 && (
                  <wa-button
                    size="small"
                    onClick={() =>
                      send(
                        target,
                        rows.filter((r) => r.error).map((r) => r.file),
                      )
                    }
                  >
                    Retry failed uploads
                  </wa-button>
                )}
                <wa-button
                  size="small"
                  onClick={() => {
                    destination(undefined);
                    set([]);
                  }}
                >
                  Dismiss uploads
                </wa-button>
              </>
            )}
          </div>
          {!collapsed && (
            <div className="upload-rows">
              {rows.map((r, i) => (
                <div className="upload-row" key={i}>
                  <span className="grow">
                    {r.file.name} · {r.state}
                  </span>
                  {r.error && (
                    <span role="alert">
                      {r.error} {target.connection && 'Check the stored file before trying again.'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {children}
    </Context.Provider>
  );
}
/** What was dropped: the files, and how many folders were left out. Read at once; the browser empties it after. */
export function dropped(transfer: DataTransfer) {
  const files: File[] = [];
  let folders = 0;
  const items = Array.from(transfer.items ?? []);
  if (!items.length) return { files: Array.from(transfer.files), folders };
  for (const item of items) {
    if (item.kind !== 'file') continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++;
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return { files, folders };
}
const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
/**
 * The whole folder view takes dropped files. While files are over it, it says where they would go, or why they cannot.
 * Where uploads are not allowed it still claims the drop, so the browser does not open the file instead.
 */
export function DropZone({
  target,
  name,
  refusal,
  children,
}: {
  target: Target;
  name: string;
  /** Why uploads are not allowed here; absent where they are. */
  refusal?: string;
  children: ReactNode;
}) {
  const { busy, send } = useUploads();
  const [over, setOver] = useState(false);
  const [notice, say] = useState('');
  const depth = useRef(0);
  const reset = () => {
    depth.current = 0;
    setOver(false);
  };
  return (
    <div
      className="dropzone"
      data-over={over || undefined}
      onDragEnter={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        depth.current++;
        setOver(true);
        say('');
      }}
      onDragOver={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = refusal ? 'none' : 'copy';
      }}
      onDragLeave={(e) => {
        if (!carriesFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      }}
      onDrop={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        reset();
        if (refusal) return say(refusal);
        const { files, folders } = dropped(e.dataTransfer);
        if (busy) return say('Wait for the current upload to finish, then drop the files again.');
        say(folders ? 'Folders cannot be uploaded. ' + (files.length ? 'The files were added.' : 'Drop files instead.') : '');
        send(target, files);
      }}
    >
      <div role="status" className="drop-notice">
        {notice && (
          <>
            <span>{notice}</span>
            <wa-button size="small" appearance="plain" onClick={() => say('')}>
              Dismiss
            </wa-button>
          </>
        )}
      </div>
      {children}
      {over && (
        <div className="drop-overlay" data-refused={refusal ? '' : undefined} aria-hidden>
          <div>
            <strong>{refusal ? 'Files cannot be uploaded here' : `Drop files to upload to ${name}`}</strong>
            <small>{refusal ?? (target.connection ? 'New names only' : 'Matching names add versions')}</small>
          </div>
        </div>
      )}
    </div>
  );
}
