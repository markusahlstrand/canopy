import { useEffect, useRef, useState } from 'react';
import { reads, useActive, useReads, type Space } from '../data';
import { ApiError, type DriveClient } from '../api.generated';
import { Dialogs, Name, useDialog, type Item } from './actions';
import type { Abilities } from './abilities';
import { useUndo } from './undo';
import { useWrite } from './write';
import { elsewhere } from '../../version-content';

export type SourceChange = Awaited<ReturnType<DriveClient['sourceChanges']>>['changes'][number];
export type Contents = Awaited<ReturnType<DriveClient['folderContents']>>;

/** How often the space is asked while the storage has something to do. Nothing is asked otherwise. */
const ASK_AGAIN_MS = 5000;

/** A folder that is here already, and that the storage is only asked to have too. Nothing waits for it. */
const inBackground = (change: SourceChange) => change.op === 'create-folder' && change.entityId !== null;

/** Is the space as the change wanted it? One that is no longer listed may as well have been stopped in another tab. */
async function isMade(space: Space, change: SourceChange) {
  const client = space.client();
  const id = change.entityId!;
  try {
    if (change.op === 'create-folder') {
      const { path } = await client.getFolder({ folderId: change.parentId });
      return !!(await client.folderByPath({ path: path ? `${path}/${change.name}` : change.name }));
    }
    const now =
      change.kind === 'file'
        ? await client.getFile({ fileId: id }).then(({ file }) => ({ name: file.name, parent: file.folder_id }))
        : await client.getFolder({ folderId: id }).then((folder) => ({ name: folder.name, parent: folder.parent_id }));
    return change.op === 'rename' ? now.name === change.newName : change.op === 'move' && now.parent === change.toParentId;
  } catch (e) {
    return change.op === 'delete' && e instanceof ApiError && [403, 404, 410].includes(e.status);
  }
}

/**
 * The changes asked of a connected space's source: those on their way, the failed ones nobody has answered,
 * and those seen to finish while this page was open. A page asks once and hands the answer down.
 */
export function useChanges(space: Space, connected: boolean) {
  const active = useActive();
  const { settle } = useUndo();
  const data = useReads(connected ? [space] : [], reads.sourceChanges({}))[0]?.data;
  const list = data?.changes ?? [];
  const [done, setDone] = useState<SourceChange[]>([]);
  const seen = useRef<SourceChange[]>([]);
  const sending = list.some((change) => change.state === 'sending');
  useEffect(() => {
    if (!sending || !active) return;
    const timer = setInterval(() => space.refresh(), ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [space, sending, active]);
  useEffect(() => {
    if (!data) return;
    const before = seen.current.filter((change) => change.state === 'sending');
    const now = data.changes ?? [];
    seen.current = now;
    // It did not go, so it is on the lists again.
    for (const change of now) if (change.op === 'delete' && change.state === 'failed') settle(space, change);
    // What finished earlier has been read by the time something new is asked for.
    if (!before.length && now.some((change) => change.state === 'sending')) setDone([]);
    const over = before.filter((change) => !inBackground(change) && !now.some(({ id }) => id === change.id));
    if (!over.length) return;
    // Folders opened in place are read again only after a save.
    space.saved();
    space.refresh();
    void Promise.all(over.map((change) => isMade(space, change))).then((made) => {
      setDone((earlier) => [...earlier, ...over.filter((_, i) => made[i])]);
      // Undone somewhere else.
      over.forEach((change, i) => !made[i] && change.op === 'delete' && settle(space, change));
    });
  }, [space, data]);
  return {
    list,
    done,
    clear: () => setDone([]),
    /** What is being asked about one file or folder. */
    of: (id: string) => list.find((change) => change.entityId === id),
    busy: (id: string) => list.some((change) => change.entityId === id && change.state === 'sending' && !inBackground(change)),
    /** A file whose delete waits for its Undo, or is past it: the space does not list it. */
    leaving: (id: string) => list.some((change) => change.entityId === id && change.state === 'sending' && change.undo !== null),
  };
}
export type Changes = ReturnType<typeof useChanges>;

const said: Record<SourceChange['op'], Record<'doing' | 'done' | 'not', (c: SourceChange) => string>> = {
  'create-folder': {
    doing: (c) => `Making the folder “${c.name}”`,
    done: (c) => `Made the folder “${c.name}”`,
    not: (c) => (inBackground(c) ? `The folder “${c.name}” is in Canopy, but not on the storage` : `The folder “${c.name}” was not made`),
  },
  rename: {
    doing: (c) => `Renaming “${c.name}” to “${c.newName}”`,
    done: (c) => `Renamed “${c.name}” to “${c.newName}”`,
    not: (c) => `“${c.name}” was not renamed to “${c.newName}”`,
  },
  move: {
    doing: (c) => `Moving “${c.name}”`,
    done: (c) => `Moved “${c.name}”`,
    not: (c) => `“${c.name}” was not moved`,
  },
  delete: {
    doing: (c) => `Deleting “${c.name}”`,
    done: (c) => `Deleted “${c.name}”`,
    not: (c) => `“${c.name}” was not deleted`,
  },
};
/** Beside the file or folder in the list. */
export function changeNote(change?: SourceChange) {
  if (!change || change.made) return '';
  if (inBackground(change)) return change.state === 'failed' ? 'Not on the storage' : '';
  if (change.state === 'failed') return change.canRetry ? `${change.op === 'rename' ? 'Rename' : change.op === 'move' ? 'Move' : 'Delete'} failed` : '';
  return change.op === 'rename' ? `Renaming to ${change.newName}…` : change.op === 'move' ? 'Moving…' : 'Deleting…';
}

/** One that the storage refused, or keeps failing at: why, and what a person can do about it. */
function Trouble({ space, change, can }: { space: Space; change: SourceChange; can: Abilities }) {
  const { run, busy, status } = useWrite(space);
  const dialog = useDialog();
  const [naming, setNaming] = useState(false);
  const failed = change.state === 'failed';
  const answer = (answer: 'retry' | 'dismiss') =>
    void run([change.id, answer], (client) =>
      client.answerSourceChange({
        changeId: change.id,
        answer,
      }),
    );
  const named = change.op === 'create-folder' || change.op === 'rename';
  const item: Item | null = !change.entityId
    ? null
    : change.kind === 'file'
      ? { id: change.entityId, name: change.name, folder_id: change.parentId }
      : { id: change.entityId, name: change.name, parent_id: change.parentId, path: change.name };
  const may = change.op === 'create-folder' ? can.create : change.op === 'delete' ? can.trash : can[change.op];
  return (
    <wa-callout variant={failed && !change.made ? 'danger' : 'warning'}>
      <div className="tools">
        <span role={failed ? 'alert' : 'status'}>
          {failed && !change.canRetry ? (
            change.error
          ) : failed ? (
            <>
              <strong>{said[change.op].not(change)}.</strong> {change.error}
              {inBackground(change) && !change.taken && ' You can use it as it is: its first file makes it there.'}
            </>
          ) : (
            <>
              <strong>{said[change.op].doing(change)}.</strong> The storage has not done it yet and is being asked again:{' '}
              {change.error}
            </>
          )}
        </span>
        {may && (
          <div className="tools">
            {failed && change.canRetry && change.taken && named && (
              <wa-button size="small" variant="brand" disabled={busy} onClick={() => setNaming(true)}>
                Pick another name
              </wa-button>
            )}
            {failed && change.canRetry && change.taken && change.op === 'move' && item && can.rename && (
              <wa-button
                size="small"
                variant="brand"
                disabled={busy}
                onClick={(e) => dialog.open('rename', e.currentTarget as HTMLElement)}
              >
                Rename it, then move
              </wa-button>
            )}
            {failed && change.canRetry && (
              <wa-button
                size="small"
                disabled={busy}
                // A delete is asked for anew, as the first time: with what is there now.
                onClick={(e) => (change.op === 'delete' ? dialog.open('trash', e.currentTarget as HTMLElement) : answer('retry'))}
              >
                Try again
              </wa-button>
            )}
            <wa-button size="small" appearance="plain" disabled={busy} onClick={() => answer('dismiss')}>
              {failed ? 'Dismiss' : 'Stop trying'}
            </wa-button>
          </div>
        )}
      </div>
      {status}
      {naming && (
        <Name
          space={space}
          title="Pick another name"
          where={space.site.name}
          label={change.kind === 'folder' ? 'Folder name' : 'Name'}
          initial={change.newName ?? change.name}
          confirm="Try with this name"
          save={(client, name) => client.answerSourceChange({ changeId: change.id, answer: 'retry', name })}
          close={() => setNaming(false)}
        />
      )}
      {item && <Dialogs space={space} item={item} can={can} mode={dialog.mode} close={dialog.close} />}
    </wa-callout>
  );
}

/** What is on its way to the space's storage, what did not work, and what has just been done. */
export function ChangeStatus({ space, changes, can, only }: { space: Space; changes: Changes; can: Abilities; only?: string }) {
  const about = (change: SourceChange) => !only || change.entityId === only;
  const list = changes.list.filter(about);
  const undo = useUndo();
  const { run, busy, status } = useWrite(space);
  // Its message may be gone, or on another page: the way back is here for as long as there is one.
  const waiting = list.filter((change) => change.undo && !undo.shown(space, change.entityId!));
  const going = list.filter((change) => change.state === 'sending' && !change.error && !change.undo && !inBackground(change));
  const done = changes.done.filter(about);
  return (
    <div className="source-changes">
      {list
        .filter((change) => change.state === 'failed' || change.error)
        .map((change) => (
          <Trouble key={change.id} space={space} change={change} can={can} />
        ))}
      <div role="status">
        {waiting.map((change) => (
          <span className="row" key={change.id}>
            “{change.name}” is being deleted from the storage.
            {can.trash && (
              <wa-button
                size="small"
                disabled={busy}
                onClick={() => void run([change.id, 'undo'], (client) => client.answerSourceChange({ changeId: change.id, answer: 'dismiss' }))}
              >
                Undo<span className="sr-only"> deleting {change.name}</span>
              </wa-button>
            )}
          </span>
        ))}
        {status}
        {going.length > 0 && (
          <span className="row">
            <wa-spinner />
            {going.length === 1 ? said[going[0]!.op].doing(going[0]!) : `Making ${going.length} changes`} on the storage…
          </span>
        )}
        {done.length > 0 && (
          <span className="row">
            {done.length === 1 ? said[done[0]!.op].done(done[0]!) : `${done.length} changes made`} on the storage.
            <wa-button size="small" appearance="plain" onClick={changes.clear}>
              Dismiss
            </wa-button>
          </span>
        )}
      </div>
    </div>
  );
}

const FOLDER = 'folder:';
/** What a folder or file holds. A file's version can outlive Canopy's copy of it, so the drive is asked where its content is. */
async function contentsOf(client: DriveClient, id: string): Promise<Contents> {
  if (id.startsWith(FOLDER)) return client.folderContents({ folderId: id.slice(FOLDER.length) });
  const { version } = await client.getFile({ fileId: id });
  return { files: 1, folders: 0, copies: version && !elsewhere(version.source) ? 1 : 0, objects: 1, here: false, seen: '' };
}
/** What these folders and files hold, counted before a person moves, renames or deletes them. */
export function useContents(space: Space, folderIds: string[], fileIds: string[] = [], attempt = 0) {
  const ids = [...folderIds.map((id) => FOLDER + id), ...fileIds].join(' ');
  const key = ids && `${attempt} ${ids}`;
  const [answer, set] = useState<{ key: string; data?: Contents[]; error?: string }>({ key: '' });
  useEffect(() => {
    if (!key) return;
    let gone = false;
    const client = space.client();
    Promise.all(ids.split(' ').map((id) => contentsOf(client, id))).then(
      (data) => !gone && set({ key, data }),
      () => !gone && set({ key, error: folderIds.length ? 'Could not count what is in the folder. Close this and try again.' : 'Could not read whether Canopy holds a copy. Close this and try again.' }),
    );
    return () => {
      gone = true;
    };
  }, [space, key]);
  const current = key === answer.key ? answer : undefined;
  return { counting: !!key && !current, data: key ? current?.data : [], error: key ? current?.error : undefined };
}
/** A folder that is moved or renamed at a source with a limit: the limit, and whether this one is within it. */
export function useFolderLimit(space: Space, items: Item[], can: Abilities, what: 'moved' | 'renamed') {
  const limit = can.limits?.moveObjects;
  const folders = limit ? items.filter((item) => !('folder_id' in item)) : [];
  const { counting, data, error } = useContents(
    space,
    folders.map((folder) => folder.id),
  );
  const over = folders.flatMap((folder, i) => {
    const holds = data?.[i]?.objects ?? 0;
    return holds > limit! ? [{ folder, holds }] : [];
  });
  return {
    stop: counting || !!error || over.length > 0,
    note: folders.length ? (
      <>
        <small>
          A folder with up to {limit} files and folders in it can be {what} from here.
          {counting && ' Counting what is in it…'}
        </small>
        {error && <p role="alert">{error}</p>}
        {over.map(({ folder, holds }) => (
          <p role="alert" key={folder.id}>
            “{folder.name}” holds {holds}, so it has to be {what} on the storage itself.
          </p>
        ))}
      </>
    ) : null,
  };
}
