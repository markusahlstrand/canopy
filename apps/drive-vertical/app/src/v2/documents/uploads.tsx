import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { useUnder } from './notices';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { notSealed, SEALED_LOOK } from '@canopy/scope-drive/spec/model';
import { refreshSourceFolder, uploadFile } from '../../api';
import { sourceAbilities } from '../../source-abilities';
import { humanSize } from '../../human-size';
import { HELD_BYTES, inMb, largestThrough } from '../../../../src/upload-size';
import { useLeaveWarning } from '../unsaved';
import { useActive, type Space } from '../data';
import { takeAsked } from '../new/target';
import { useDocPanel } from '../document-panel/context';
import { docs, uploadTo } from './queue';
import { largeFailure, sendLarge } from './large';
import { SourceUploadError } from '@substrat-run/app-client/source-upload';
type Transfer = { file: File; state: string; error?: string; /** Sending it again would end the same way. */ final?: boolean;
  /** One that goes straight to the storage: how much of it is there, and how to call it off while it is on its way. */
  sent?: number; cancel?: () => void };
export type Connection = Awaited<ReturnType<import('../api.generated').DriveClient['getSource']>>['source'];
type Target = { space: Space; id: string; path: string; connection: Connection };
/** The browser's own words for a lost connection say little to a person. */
const whyNot = (e: unknown) => (e instanceof TypeError ? 'The connection was lost. Try again.' : (e instanceof Error && e.message) || 'The upload failed. Try again.');
/** How much a storage takes from the browser itself, where that is possible. A file over `HELD_BYTES` then goes that way. */
const direct = (to: Target) => (to.connection && sourceAbilities(to.connection).directBytes) || 0;
/** The largest file that may be put here. */
const largest = (to: Target) => direct(to) || largestThrough(!!to.connection);
const tooLarge = (file: File, to: Target) => {
  const most = largest(to);
  return `It is ${humanSize(file.size)}, and a file may be up to ${most < 1024 ** 3 ? inMb(most) : humanSize(most)} here.${to.connection ? '' : ' A space with its own storage takes larger ones.'}`;
};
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
  // The document panel's live width (it is resized elsewhere), so this panel sits beside it.
  const [docWidth, setDocWidth] = useState(0);
  useEffect(() => {
    if (!open) return setDocWidth(0);
    // The panel first appears as a loading frame and is then replaced by the real one, so the element is looked up
    // again whenever the page beside it changes.
    let watcher: ResizeObserver | undefined;
    let current: Element | null = null;
    const track = () => {
      const panel = document.querySelector('.doc-panel');
      if (panel === current) return;
      watcher?.disconnect();
      current = panel;
      if (!panel) return setDocWidth(0);
      watcher = new ResizeObserver(() => setDocWidth(panel.getBoundingClientRect().width));
      watcher.observe(panel);
    };
    track();
    const changes = new MutationObserver(track);
    changes.observe(document.querySelector('.split') ?? document.body, { childList: true });
    return () => {
      changes.disconnect();
      watcher?.disconnect();
    };
  }, [open]);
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
    // The small ones first: none of them waits for a film.
    files = [...files].sort((a, b) => Number(a.size > HELD_BYTES) - Number(b.size > HELD_BYTES));
    const batch = files.map((file): Transfer => ({ file, state: 'Waiting' }));
    const most = largest(to);
    // Each is on the folder's list at once, and off it again if it does not go.
    const queue = docs(space);
    const drawn = files.map((file) => {
      const change = uploadTo({ id, path: to.path }, file, async () => ({ id: '' }));
      queue.begin(change);
      return change.id;
    });
    const update = () => set(batch.map((row) => ({ ...row })));
    try {
      for (const [at, row] of batch.entries()) {
        if (hold.current)
          await new Promise<void>((resolve) => {
            resume.current = resolve;
          });
        if (stop.current) {
          row.state = 'Cancelled';
          queue.drop(drawn[at]!);
          continue;
        }
        // Said before anything is sent: a large file would otherwise go all the way to be refused.
        if (row.file.size > most) {
          row.state = 'Too large';
          row.error = tooLarge(row.file, to);
          row.final = true;
          queue.drop(drawn[at]!);
          update();
          continue;
        }
        // A file sent to the storage itself never passes Canopy, so it is looked at here. The rest is refused there too.
        const misnamed = await row.file.slice(0, SEALED_LOOK).arrayBuffer().then((start) => notSealed(row.file.name, new Uint8Array(start)), () => null);
        if (misnamed) {
          row.state = 'Not encrypted';
          row.error = misnamed;
          row.final = true;
          queue.drop(drawn[at]!);
          update();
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
          if (direct(to) && row.file.size > HELD_BYTES) {
            await straight(row, to, update);
            queue.finish(drawn[at]!);
            space.saved();
            // Canopy then reads the folder at the storage, and knows the file for what is there.
            void refreshSourceFolder(id, space.site.slug, true).catch(() => {});
            row.state = 'Uploaded';
            update();
            continue;
          }
          const made = await uploadFile(id, row.file, space.site.slug, undefined, connected);
          queue.finish(drawn[at]!, made);
          space.saved();
          row.state = connected ? 'Uploaded · check file for send status' : 'Uploaded';
        } catch (e) {
          if (e instanceof SourceUploadError && e.kind === 'cancelled') {
            row.state = 'Cancelled';
            queue.drop(drawn[at]!);
          } else {
            const large = row.sent === undefined ? undefined : largeFailure(e, (e as { said?: string }).said);
            row.error = large?.why ?? whyNot(e);
            row.final = large?.final;
            queue.drop(drawn[at]!, row.error);
            row.state = 'Failed';
          }
        }
        update();
      }
    } finally {
      drawn.forEach((one) => queue.drop(one));
      update();
      lock.current = false;
      working(false);
      toggle(false);
      space.refresh();
    }
  }

  /** A file sent from here to the storage itself, saying how far it is a few times a second. */
  async function straight(row: Transfer, to: Target, update: () => void) {
    const calls = new AbortController();
    row.sent = 0;
    row.cancel = () => {
      row.cancel = undefined;
      row.state = 'Cancelling';
      update();
      calls.abort();
    };
    update();
    let drawn = 0;
    try {
      await sendLarge({ space: to.space.site.slug, folderId: to.id }, row.file, {
        signal: calls.signal,
        onProgress: (loaded) => {
          row.sent = loaded;
          if (Date.now() - drawn < 250) return;
          drawn = Date.now();
          update();
        },
      });
    } finally {
      row.cancel = undefined;
    }
  }

  // Notifications stack above it, and above the bar of what is picked.
  const under = useUnder();
  const done = rows.filter((r) => r.state.startsWith('Uploaded')).length;
  const failed = rows.filter((r) => r.error).length;
  // Through Canopy a file may have reached the storage though the answer was lost, so it is looked for first. One
  // sent straight there goes on where it was.
  const again = rows.filter((r) => r.error && !r.final && (!target?.connection || r.sent !== undefined)).map((r) => r.file);
  const summary = busy
    ? `Uploading ${Math.min(done + failed + 1, rows.length)} of ${rows.length}`
    : `${done} of ${rows.length} uploaded${failed ? ` · ${failed} failed` : ''}`;
  return (
    <Context.Provider value={{ busy, send }}>
      {target && visible.includes(target.space) && (
        <section
          ref={under}
          className="upload-panel"
          aria-label="Uploads"
          style={open ? ({ '--doc-w': docWidth + 'px' } as CSSProperties) : undefined}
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
                {again.length > 0 && (
                  <wa-button
                    size="small"
                    onClick={() =>
                      send(target, again)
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
                    {r.sent !== undefined && !r.error && busy && r.state !== 'Uploaded' && r.state !== 'Cancelled' && ` ${humanSize(r.sent)} of ${humanSize(r.file.size)}`}
                  </span>
                  {r.cancel && (
                    <wa-button size="small" appearance="plain" onClick={r.cancel}>
                      Cancel<span className="sr-only"> the upload of {r.file.name}</span>
                    </wa-button>
                  )}
                  {r.sent !== undefined && r.state === 'Uploading' && (
                    <progress aria-label={`Upload of ${r.file.name}`} max={r.file.size} value={r.sent} />
                  )}
                  {r.error && (
                    <span role="alert">
                      {r.error} {target.connection && !r.final && r.sent === undefined && 'Check the stored file before trying again.'}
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
/** The folder's dialogs sit inside the zone, so their events bubble to it. */
const inDialog = (e: DragEvent) => !!(e.target as Element).closest?.('dialog');
const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
/**
 * The whole folder view takes dropped files. While files are over it, it says where they would go, or why they cannot.
 * Where uploads are not allowed it still claims the drop, so the browser does not open the file instead.
 */
export function DropZone({
  target,
  name,
  refusal,
  settled,
  mayCreate,
  children,
}: {
  target: Target;
  name: string;
  /** Why uploads are not allowed here; absent where they are. */
  refusal?: string;
  /** What may be done here is known, or cannot be found out. */
  settled: boolean;
  mayCreate: boolean;
  children: ReactNode;
}) {
  const { busy, send } = useUploads();
  const [over, setOver] = useState(false);
  const [notice, say] = useState('');
  const active = useActive();
  // What New was asked for before this space was open.
  useEffect(() => {
    if (!active || !settled || busy) return;
    const files = takeAsked(target.space.site.slug, (what) => ('files' in what ? what.files : undefined));
    if (files) {
      if (refusal) say(refusal);
      else void send(target, files);
    }
    if (!mayCreate && takeAsked(target.space.site.slug, (what) => ('folder' in what ? true : undefined))) say('Folders cannot be made here.');
  }, [active, settled, busy]);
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
        if (inDialog(e)) return;
        depth.current++;
        setOver(true);
        say('');
      }}
      onDragOver={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = refusal || inDialog(e) ? 'none' : 'copy';
      }}
      onDragLeave={(e) => {
        if (!carriesFiles(e) || inDialog(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      }}
      onDrop={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        reset();
        // An open panel is in front of the folder: a drop on it is not a drop on the folder.
        if (inDialog(e)) return;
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
