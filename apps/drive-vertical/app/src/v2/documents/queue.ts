import type { ReadOf } from '@substrat-run/app-client';
import { record, setSource } from '../activity/log';
import { sourceEntry } from '../activity/list';
import { Queue, type Change, type Layer, type Space } from '../data';
import type { DriveClient, File } from '../api.generated';
import type { SourceChange } from './changes';
import type { Item } from './actions';
import type { NameMode } from '../../names';
import { askedFor, compareText as order, sorted, type Listed, type Sort } from './sort';

export type FolderRow = Awaited<ReturnType<DriveClient['listFolders']>>['entries'][number];
type Row = File | FolderRow;

/** The id a folder or file has until Canopy has made it. Nothing is asked of the server about one. */
export const PENDING = 'pending:';
export const isPending = (id: string) => id.startsWith(PENDING);

/**
 * What a person asked for in a space's documents: made, renamed, moved, deleted, or uploaded. It is drawn
 * over the lists and pages at once, and stays drawn until a read after it has answered.
 */
export type DocChange = Change & {
  op: 'create-folder' | 'rename' | 'move' | 'delete' | 'upload';
  kind: 'file' | 'folder';
  /** The file or folder. For one being made, an id of its own until Canopy answers. */
  entityId: string;
  /** What it was called; for one being made, what it is called. */
  name: string;
  newName?: string;
  /** Where it was; for one being made, where it goes. */
  parentId: string;
  toParentId?: string;
  toPath?: string;
  /** As it was drawn when asked, to draw it where it is going. */
  row?: Row;
  /** In the order asked. */
  seq?: number;
  /** The write itself. Asked again as it was, so a retry is the same request. */
  act: (api: DriveClient) => Promise<unknown>;
  /** What it is called when it was not done. */
  not: string;
  /** A delete that was refused because the folder holds something else by now: what to ask about again. */
  review?: Item;
  /** Why it was done and the folder stays all the same, as Canopy answered (a delete's `kept`). */
  note?: string;
  /** Refused, and said without what it named (`unnamed`): it can only be dismissed. */
  unnamed?: boolean;
};
/** Done and answered, and still drawn until a read that came after it has landed. */
type Settled = { change: DocChange; version: number; at: number; real?: { id: string; path?: string }; via?: string; gone?: number };
type View = { kind: 'file' | 'folder'; row?: Row; name?: string; parent?: string; path?: string; gone?: boolean };
type Answer = { id?: string; path?: string; change?: { id: string } | null; kept?: string } | undefined;

const KEEP_MS = 5 * 60_000;
/** What is said of a change refused as not there or not allowed, which names nothing. */
export const UNNAMED = {
  title: 'A change to the documents',
  not: 'A change to the documents was not made',
  why: 'What it was for is no longer there, or no longer yours to change.',
};
const lastSegment = (path: string, name: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '') + name;

export const docs = (space: Space) => space.queue('documents', () => new DocsQueue(space));

export class DocsQueue extends Queue<DocChange> implements Layer {
  /** An ordinary change that went well leaves no line behind. */
  readonly quiet = true;
  private readonly settled = new Map<string, Settled>();
  /** Uploads that are chosen and not done. They are drawn too, but are sent by the upload panel. */
  private readonly uploads = new Map<string, DocChange>();
  /** A folder's id before it was made, and after. */
  private readonly made = new Map<string, string>();
  /** A folder that was never made: where it would have been. */
  private readonly lost = new Map<string, { name: string; parentId: string }>();
  private source: { list: SourceChange[]; asOf: number } = { list: [], asOf: -1 };
  private count = 0;
  private lane: Promise<unknown> = Promise.resolve();
  private seen = '';

  constructor(space: Space) {
    super(space, (api, change) => this.perform(api, change));
    space.draw(this);
  }

  /**
   * Refused as not there (404) or not allowed (403): what it was about may be gone, or in a folder the
   * person no longer sees (#514). It is said without its name, or where it was going, until the space
   * has said the person may still read it (`stillSeen`); a hidden one and a gone one stay said the same
   * way. Such a change is not asked again: it can only be dismissed, and nothing it named is kept to
   * draw. A change refused for another reason, or about what can still be read, is said as before.
   */
  protected override unnamed(failed: DocChange, status: number): DocChange | undefined {
    if (status !== 403 && status !== 404) return undefined;
    return {
      ...failed,
      unnamed: true,
      name: '', newName: undefined, toPath: undefined, row: undefined, review: undefined, missing: undefined,
      title: UNNAMED.title,
      not: UNNAMED.not,
      error: UNNAMED.why,
    };
  }
  /** Whether the person may still read what a change is about: for one not made yet, the folder it was for. Not when that can't be told. */
  override async stillSeen(change: DocChange): Promise<boolean> {
    const made = !isPending(change.entityId) && change.op !== 'create-folder' && change.op !== 'upload';
    const api = this.space.client();
    try {
      if (made && change.kind === 'file') await api.getFile({ fileId: change.entityId });
      else await api.getFolder({ folderId: made ? change.entityId : change.parentId });
      return true;
    } catch {
      return false;
    }
  }

  /** Ask for a change. It is drawn at once; what it is told is on its way after what was asked before. */
  ask(change: Omit<DocChange, 'seq'>) {
    this.sweep();
    return this.send({ ...change, seq: ++this.count });
  }
  /** Ask again for one that was not done: as before for one that was never answered, anew for one that was refused. */
  again(change: DocChange) {
    // Said without what it named: nothing is kept to ask again with, or to draw while it is asked.
    if (change.unnamed) return Promise.resolve();
    return this.send({ ...change, refusal: undefined, error: undefined, key: change.refusal ? crypto.randomUUID() : change.key });
  }
  private async perform(api: DriveClient, change: DocChange) {
    const run = this.lane.then(async () => {
      const answer = (await change.act(api)) as Answer;
      this.record(change, answer);
    });
    this.lane = run.catch(() => {});
    return run;
  }
  private record(change: DocChange, answer: Answer) {
    // A folder that stays for the files deleted from it: nothing to draw, only why, on its line in the activity list.
    if (answer?.kept) {
      change.note = answer.kept;
      return;
    }
    // Where the space has its own storage the answer can be the request, not a folder: its id is the
    // request's and no folder has it (the storage makes the folder later, under an id of its own).
    // That is not a place anything can be moved into, so it is never taken for the folder.
    const requested = !!answer?.change && answer.id === answer.change.id;
    const make = change.op === 'create-folder' && answer?.id && !requested;
    if (make) this.made.set(change.entityId, answer.id!);
    this.settled.set(change.id, {
      change,
      // The space counts this save when this returns.
      version: this.space.saveVersion + 1,
      at: Date.now(),
      real: make ? { id: answer.id!, path: answer.path } : undefined,
      via: answer?.change?.id,
    });
  }
  private sweep() {
    const old = Date.now() - KEEP_MS;
    for (const [id, one] of this.settled) if (one.at < old) this.settled.delete(id);
  }
  override discard(id: string) {
    const change = this.pending.get(id);
    if (change?.op === 'create-folder') this.lost.set(change.entityId, { name: change.name, parentId: change.parentId });
    super.discard(id);
  }

  // Uploads: sent one by one by the upload panel, which keeps its own pause and cancel.
  begin(change: Omit<DocChange, 'seq'>) {
    this.uploads.set(change.id, { ...change, seq: ++this.count });
    this.space.emit();
  }
  /** It went. `file` is what the space answered; left out where only the storage did, and its id comes with the next read. */
  finish(id: string, file?: { id: string }) {
    const change = this.uploads.get(id);
    if (!change) return;
    this.uploads.delete(id);
    record(this.space, change, 'done');
    this.settled.set(id, {
      change,
      version: this.space.saveVersion + 1,
      at: Date.now(),
      real: file && { id: file.id },
    });
    this.space.emit();
  }
  /** It did not, or was called off. */
  drop(id: string, error?: string) {
    const change = this.uploads.get(id);
    // One that failed is told in the activity list; one called off is not.
    if (change && error) record(this.space, { ...change, error }, 'failed');
    if (this.uploads.delete(id)) this.space.emit();
  }

  /** What is on its way to the storage, as the space last said. */
  seeing(list: SourceChange[], asOf: number | undefined) {
    const now = JSON.stringify(list.map((c) => [c.id, c.state, c.waiting]));
    const before = JSON.stringify(this.source.list.map((c) => [c.id, c.state, c.waiting]));
    const at = Math.max(asOf ?? -1, this.source.asOf);
    const before_at = this.source.asOf;
    // One that was on its way and is no more: the lists have to be read again before it stops being drawn.
    for (const one of this.settled.values())
      if (one.via && !one.gone && this.source.list.some((c) => c.id === one.via) && !list.some((c) => c.id === one.via))
        one.gone = this.space.saveVersion + 1;
    this.source = { list, asOf: at };
    setSource(this.space.site.slug, list.map((c) => sourceEntry(this.space, c)));
    if (now !== before || at !== before_at) this.space.emit();
  }
  /** Is this change of the storage's one that is drawn here already? Then it has no line of its own. */
  covers(changeId: string) {
    const listed = this.source.list.some((c) => c.id === changeId && c.state === 'sending' && !c.waiting);
    return listed && [...this.settled.values()].some((one) => one.via === changeId);
  }

  /** The folder a placeholder became, once it has. */
  real(id: string) {
    return this.made.get(id);
  }
  /** A folder that was asked for and not made, or the one that is still being made. */
  placeholder(id: string) {
    const change = [...this.pending.values()].find((c) => c.entityId === id);
    if (change) return { name: change.name, parentId: change.parentId, path: (change.row as FolderRow | undefined)?.path ?? change.name, failed: !!change.error, id: change.id };
    const settled = [...this.settled.values()].find((s) => s.change.entityId === id)?.change;
    if (settled) return { name: settled.name, parentId: settled.parentId, path: (settled.row as FolderRow | undefined)?.path ?? settled.name, failed: false, id: settled.id };
    const lost = this.lost.get(id);
    return lost && { ...lost, path: lost.name, failed: true, id };
  }
  /** Something to do with this file or folder is on its way. */
  busy(id: string) {
    return this.optimistic.some((c) => c.entityId === id) || [...this.uploads.values()].some((c) => c.entityId === id);
  }
  /** The uploads that are chosen and not done, for the activity list. */
  inFlight = () => this.uploads.values();
  get failed() {
    return [...this.pending.values()].filter((c) => c.error);
  }
  get sending() {
    return this.optimistic.length > 0 || this.uploads.size > 0;
  }

  // What is drawn.
  signature() {
    return [
      [...this.pending.values()].map((c) => c.id + (c.error ? '!' : '')).join(),
      [...this.settled.keys()].join(),
      [...this.settled.values()].map((s) => s.gone ?? '').join(),
      [...this.uploads.keys()].join(),
      // What the storage is doing only matters while a change of ours is waiting on it.
      ...([...this.settled.values()].some((s) => s.via)
        ? [this.source.asOf, this.source.list.map((c) => c.id + c.state + (c.waiting ? 'w' : '')).join()]
        : []),
    ].join('|');
  }
  /** Is a settled change still to be drawn, for a read that is as of `asOf`? */
  private drawnFrom(one: Settled, asOf: number | undefined) {
    if (asOf === undefined) return false;
    // Whatever was not heard, a settled change is not drawn for ever: the lists answer for it by then.
    if (Date.now() - one.at > KEEP_MS) return false;
    if (asOf < one.version) return true;
    if (!one.via) return false;
    // The storage has not done it yet: Canopy's lists say what they said.
    const asked = this.source.list.find((c) => c.id === one.via);
    if (asked) return asked.state === 'sending' && !asked.waiting;
    if (this.source.asOf < one.version) return true;
    return one.gone !== undefined && asOf < one.gone;
  }
  /** Every file and folder a change has to do with, as it is to be. */
  private view(asOf: number | undefined) {
    const changes = [
      ...[...this.settled.values()].filter((one) => this.drawnFrom(one, asOf)).map((one) => ({ change: one.change, real: one.real })),
      ...this.optimistic.map((change) => ({ change, real: undefined })),
      ...[...this.uploads.values()].map((change) => ({ change, real: undefined })),
    ].sort((a, b) => (a.change.seq ?? 0) - (b.change.seq ?? 0));
    const views = new Map<string, View>();
    for (const { change, real } of changes) {
      const id = real?.id ?? this.made.get(change.entityId) ?? change.entityId;
      const view = views.get(id) ?? { kind: change.kind, row: change.row };
      if (change.op === 'create-folder' || change.op === 'upload') {
        view.row = { ...change.row!, id } as Row;
        view.parent = change.parentId;
        view.name = change.name;
        if (real?.path) view.path = real.path;
      } else if (change.op === 'rename') {
        view.name = change.newName;
        const was = view.path ?? (view.row as FolderRow | undefined)?.path;
        if (change.kind === 'folder' && was) view.path = lastSegment(was, change.newName!);
      } else if (change.op === 'move') {
        view.parent = change.toParentId;
        if (change.kind === 'folder' && change.toPath !== undefined)
          view.path = (change.toPath ? change.toPath + '/' : '') + (view.name ?? change.name);
      } else view.gone = true;
      views.set(id, view);
    }
    return views;
  }

  private list<R extends Row>(
    kind: 'file' | 'folder',
    parent: string,
    rows: R[],
    asOf: number | undefined,
    sort: (all: R[]) => R[],
    patch: (row: R, view: View) => R,
    make: (view: View) => R,
  ): R[] {
    const views = this.view(asOf);
    if (!views.size) return rows;
    let changed = false;
    const out: R[] = [];
    const present = new Set<string>();
    for (const row of rows) {
      present.add(row.id);
      const view = views.get(row.id);
      if (!view) {
        out.push(row);
        continue;
      }
      if (view.gone || (view.parent !== undefined && view.parent !== parent)) {
        changed = true;
        continue;
      }
      const next = patch(row, view);
      if (next !== row) changed = true;
      out.push(next);
    }
    for (const [id, view] of views) {
      if (view.kind !== kind || present.has(id) || view.gone || view.parent !== parent || !view.row) continue;
      // An upload that adds a version to a file that is listed adds no row.
      if (view.row && !isFolderRow(view.row) && out.some((row) => row.name === (view.name ?? view.row!.name))) continue;
      out.push(make(view));
      changed = true;
    }
    return changed ? sort(out) : rows;
  }

  apply(query: ReadOf<unknown>, data: unknown, asOf: number | undefined): unknown {
    const input = (query.input ?? {}) as Record<string, unknown>;
    switch (query.operation) {
      case 'drive/list-folders':
        return this.folders(String(input.folderId), data as FolderRow[], input.order === 'desc' ? 'desc' : 'asc', asOf);
      case 'drive/list-folder':
        return this.files(
          String(input.folderId),
          data as File[],
          askedFor(input),
          asOf,
          input.names === 'original' ? 'original' : 'better',
        );
      case 'drive/get-folder': {
        const folder = data as { id: string; name: string; parent_id: string };
        const view = this.view(asOf).get(folder.id);
        if (!view || view.gone) return data;
        const name = view.name ?? folder.name;
        const parent = view.parent ?? folder.parent_id;
        return name === folder.name && parent === folder.parent_id ? data : { ...folder, name, parent_id: parent };
      }
      case 'drive/get-file': {
        const answer = data as { file?: File };
        return answer.file ? { ...answer, file: this.file(answer.file, asOf) } : data;
      }
      case 'drive/search': {
        const answer = data as { hits?: File[] };
        if (!answer.hits) return data;
        const views = this.view(asOf);
        if (!views.size) return data;
        const hits = answer.hits.filter((hit) => !views.get(hit.id)?.gone).map((hit) => this.file(hit, asOf, views));
        return hits.length === answer.hits.length && hits.every((hit, i) => hit === answer.hits![i]) ? data : { ...answer, hits };
      }
    }
    return data;
  }
  /** One file, with what was asked of it, wherever it is read. */
  file(file: File, asOf: number | undefined, views = this.view(asOf)): File {
    const view = views.get(file.id);
    if (!view || view.gone) return file;
    const name = view.name ?? file.name;
    const folder = view.parent ?? file.folder_id;
    if (name === file.name && folder === file.folder_id) return file;
    return {
      ...file,
      name,
      folder_id: folder,
      original_name: name !== file.name ? (file.original_name ?? file.name) : file.original_name,
      // A rename pins the name, as the server does, so it leads whatever was suggested.
      pinned_name: name !== file.name ? name : file.pinned_name,
    };
  }
  folders(parent: string, rows: FolderRow[], dir: 'asc' | 'desc', asOf?: number) {
    return this.list<FolderRow>(
      'folder',
      parent,
      rows,
      asOf,
      (all) => all.sort((a, b) => (dir === 'asc' ? 1 : -1) * order(a.name, b.name)),
      (row, view) => {
        const name = view.name ?? row.name;
        const path = view.path ?? row.path;
        return name === row.name && path === row.path && (view.parent ?? row.parent_id) === row.parent_id
          ? row
          : { ...row, name, path, parent_id: view.parent ?? row.parent_id };
      },
      (view) => {
        const row = view.row as FolderRow;
        return { ...row, name: view.name ?? row.name, path: view.path ?? row.path, parent_id: view.parent ?? row.parent_id };
      },
    );
  }
  files(parent: string, rows: Listed[], sort: Sort, asOf?: number, names: NameMode = 'better') {
    const views = this.view(asOf);
    return this.list<Listed>(
      'file',
      parent,
      rows,
      asOf,
      (all) => sorted(all, sort, names),
      (row) => this.file(row, asOf, views),
      (view) => {
        const row = view.row as File;
        const name = view.name ?? row.name;
        return { ...row, name, folder_id: view.parent ?? row.folder_id, pinned_name: name !== row.name ? name : row.pinned_name };
      },
    );
  }
}
const isFolderRow = (row: Row): row is FolderRow => !('folder_id' in row);

const file = (item: Item): File =>
  ({
    state: 'live',
    deleted_at: null,
    suggested_name: null,
    suggested_version_id: null,
    pinned_name: null,
    original_name: null,
    current_version_id: null,
    created_at: '',
    updated_at: '',
    ...item,
  }) as File;
const folder = (item: Item): FolderRow =>
  ({ created_at: '', created_by: '', empty: false, ...item }) as FolderRow;
export const isFile = (item: Item): item is Extract<Item, { folder_id: string }> => 'folder_id' in item;
const parentOf = (item: Item) => (isFile(item) ? item.folder_id : item.parent_id);
const ids = () => ({ id: crypto.randomUUID(), key: crypto.randomUUID() });

/** A folder named, inside `parent`. It has an id of its own until Canopy has made it. */
export function makeFolder(parent: { id: string; path: string }, name: string): Omit<DocChange, 'seq'> {
  const id = PENDING + crypto.randomUUID();
  return {
    ...ids(),
    title: `Make the folder “${name}”`,
    says: true,
    op: 'create-folder',
    kind: 'folder',
    entityId: id,
    name,
    parentId: parent.id,
    row: folder({ id, name, parent_id: parent.id, path: parent.path ? parent.path + '/' + name : name, empty: true } as Item),
    not: `The folder “${name}” was not made`,
    act: (api) => api.createFolder({ parentId: parent.id, name }),
  };
}
export function renameTo(item: Item, newName: string): Omit<DocChange, 'seq'> {
  return {
    ...ids(),
    title: `Rename “${item.name}”`,
    says: true,
    op: 'rename',
    kind: isFile(item) ? 'file' : 'folder',
    entityId: item.id,
    name: item.name,
    newName,
    parentId: parentOf(item),
    row: isFile(item) ? file(item) : folder(item),
    not: `“${item.name}” was not renamed to “${newName}”`,
    act: (api) => (isFile(item) ? api.renameFile({ fileId: item.id, name: newName }) : api.renameFolder({ folderId: item.id, name: newName })),
  };
}
export function moveTo(item: Item, to: { id: string; path: string }): Omit<DocChange, 'seq'> {
  return {
    ...ids(),
    title: `Move “${item.name}”`,
    says: true,
    op: 'move',
    kind: isFile(item) ? 'file' : 'folder',
    entityId: item.id,
    name: item.name,
    parentId: parentOf(item),
    toParentId: to.id,
    toPath: to.path,
    row: isFile(item) ? file(item) : folder(item),
    not: `“${item.name}” was not moved`,
    missing: `“${item.name}” or the folder you chose is no longer there. Reload the page and try again.`,
    act: (api) => (isFile(item) ? api.moveFile({ fileId: item.id, folderId: to.id }) : api.moveFolder({ folderId: item.id, parentId: to.id })),
  };
}
/** Take it away: to Canopy's trash, or for good from the storage. `act` is the person's yes, as it was given. */
export function takeAway(item: Item, act: (api: DriveClient) => Promise<unknown>, forGood: boolean): Omit<DocChange, 'seq'> {
  return {
    ...ids(),
    title: `${forGood ? 'Delete' : 'Move to trash'} “${item.name}”`,
    says: true,
    op: 'delete',
    kind: isFile(item) ? 'file' : 'folder',
    entityId: item.id,
    name: item.name,
    parentId: parentOf(item),
    row: isFile(item) ? file(item) : folder(item),
    not: forGood ? `“${item.name}” was not deleted` : `“${item.name}” was not moved to trash`,
    act,
    review: forGood ? item : undefined,
  };
}
/** A file chosen to be uploaded. */
export function uploadTo(parent: { id: string; path: string }, upload: globalThis.File, send: () => Promise<{ id: string }>): Omit<DocChange, 'seq'> {
  const id = PENDING + crypto.randomUUID();
  const now = new Date().toISOString();
  return {
    ...ids(),
    title: `Upload “${upload.name}”`,
    op: 'upload',
    kind: 'file',
    entityId: id,
    name: upload.name,
    parentId: parent.id,
    row: file({ id, folder_id: parent.id, name: upload.name, created_at: now, updated_at: now, size: upload.size } as unknown as Item),
    not: `“${upload.name}” was not uploaded`,
    act: send,
  };
}
