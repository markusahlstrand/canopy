import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { uploadFile } from '../../api';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';
type Transfer = { file: File; state: string; error?: string };
type Target = {
  space: Space;
  id: string;
  path: string;
  connection: Awaited<ReturnType<import('../api.generated').DriveClient['getSource']>>['source'];
};
const Context = createContext<{ busy: boolean; send: (target: Target, files: File[]) => void } | null>(null);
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

  return (
    <Context.Provider value={{ busy, send }}>
      {target && visible.includes(target.space) && (
        <div className="panel editor">
          <strong>
            {target.space.site.name} / {target.path} · {rows.filter((r) => r.state.startsWith('Uploaded')).length} of{' '}
            {rows.length} uploaded
          </strong>
          {busy ? (
            <div className="tools">
              <wa-button onClick={() => toggle(!paused)}>{paused ? 'Resume' : 'Pause after current file'}</wa-button>
              <wa-button
                onClick={() => {
                  stop.current = true;
                  toggle(false);
                }}
              >
                Cancel waiting files
              </wa-button>
            </div>
          ) : (
            <wa-button
              onClick={() => {
                destination(undefined);
                set([]);
              }}
            >
              Dismiss uploads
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
                    {r.error} {target.connection && 'Check the stored file before trying again.'}
                  </span>
                )}
              </div>
            ))}
          </div>
          {!busy && !target.connection && rows.some((r) => r.error) && (
            <wa-button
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
        </div>
      )}
      {children}
    </Context.Provider>
  );
}
export function Upload(target: Target) {
  const { space, path, connection } = target;
  const picker = useRef<HTMLInputElement>(null);
  const { busy, send } = useContext(Context)!;
  return (
    <div
      className="panel editor"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        send(target, Array.from(e.dataTransfer.files));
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
          send(target, Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      <div className="tools">
        <wa-button disabled={busy} onClick={() => picker.current?.click()}>
          Upload files
        </wa-button>
        <small>Or drop files here · {connection ? 'New names only' : 'Matching names add versions'}</small>
      </div>
    </div>
  );
}
