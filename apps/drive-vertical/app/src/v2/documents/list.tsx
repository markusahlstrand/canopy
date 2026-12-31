import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { ArrowDown, ArrowUp, Download, ExternalLink, FolderInput, FolderOpen, FolderPlus, MoreHorizontal, Trash2 } from 'lucide-react';
import '@substrat-run/elements/entity-table';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import type { Page, TableQuery, TableSource } from '@substrat-run/elements/entity-table-model';
import { ROOT_FOLDER_ID, versionContentUrl } from '../../api';
import { FOLDERS_VIEW } from '../../../../src/space-settings';
import { NameModeContext, shownName } from '../../names';
import { showNames } from './shown-names';
import { reads, useActive, type Space } from '../data';
import { navigate } from '../route';
import { Loading, ReadError } from '../ui';
import { usePaged } from './pages';
import { giveBack, Menu, PointMenu, pressed, useTouch, type MenuItem } from '../menu';
import { accessItem, changeItems, Delete, deleteForGood, Dialogs, MoveMany, TrashMany, trashLabel, parentOf, useDialog, type Item, type Mode } from './actions';
import { DocumentIcon, FolderIcon, displayDate } from './display';
import { remember } from './known';
import { useUnder } from './notices';
import { Names } from './index';
import { url, viewHref } from './links';
import { DocLink, useDocPanel, type DocSource } from '../document-panel/context';
import type { Abilities } from './abilities';
import { changeNote, type Changes } from './changes';
import { useUndo } from './undo';
import { docs as queueOf, isPending, moveTo as moveItem, takeAway } from './queue';
import { asked, folderOrder, readSort, saveSort, sorted, SORTS, type Listed, type Sort, type SortKey } from './sort';
import { humanSize } from '../../human-size';

type FolderItem = Extract<Item, { path: string }>;
type Row = FolderItem | Listed;
type Table = SubEntityTable<Row, SortKey>;
type ColumnKey = 'name' | 'added' | 'modified' | 'size' | 'actions';

const SIZE = 50;
const isFolder = (row: Row): row is FolderItem => !('folder_id' in row);
/** A folder may not go into itself or anything under it, and nothing moves to where it already is. */
const takes = (target: Row, dragged: Row[]) =>
  isFolder(target) &&
  !isPending(target.id) &&
  dragged.every(
    (row) =>
      row.id !== target.id &&
      !isPending(row.id) &&
      parentOf(row) !== target.id &&
      !(isFolder(row) && target.path.startsWith(row.path + '/')),
  );
/** Without what another of them already takes along, however far down: that must not be moved on its own. */
function topmost(rows: Row[], known: ReadonlyMap<string, Row>) {
  const ids = new Set(rows.map((row) => row.id));
  return rows.filter((row) => {
    for (let id = parentOf(row); id; ) {
      if (ids.has(id)) return false;
      const up = known.get(id);
      id = up ? parentOf(up) : '';
    }
    return true;
  });
}
/**
 * A folder's name. Not an anchor: the table leaves clicks on anchors to the anchor, and here a click picks the row
 * and a double-click, Enter or a tap opens it. New tab by cmd/ctrl-click or middle-click, as a link would.
 */
function FolderName({ href, children }: { href: string; children: ReactNode }) {
  const tab = (event: MouseEvent | React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    window.open(href, '_blank', 'noopener');
  };
  return (
    <span
      role="link"
      className="folder-name"
      data-href={href}
      onClickCapture={(e) => (e.metaKey || e.ctrlKey) && tab(e)}
      onAuxClick={(e) => e.button === 1 && tab(e)}
    >
      {children}
    </span>
  );
}

/** Who saved what the file holds now, or the source that brought it. */
const addedBy = (file: Listed, viewer: string | undefined, from: string | undefined) =>
  viewer && file.added_by === viewer ? 'You' : (file.added_by_label ?? from ?? '—');

/** The order of the list, for whoever does not think of pressing a heading, and in words for each direction. */
function SortMenu({ sort, set }: { sort: Sort; set: (sort: Sort) => void }) {
  const names = useContext(NameModeContext);
  const words = SORTS[sort.key];
  const Arrow = sort.order === 'asc' ? ArrowUp : ArrowDown;
  return (
    <Menu
      className="sort-menu"
      about="Sort by"
      size="small"
      appearance="plain"
      items={[
        ...(Object.keys(SORTS) as SortKey[]).map((key) => ({ value: key, label: SORTS[key].label, checked: key === sort.key })),
        ...(['asc', 'desc'] as const).map((order, i) => ({ value: order, label: words[order], checked: order === sort.order, divided: i === 0 })),
        { value: 'names', label: 'Original names', checked: names === 'original', divided: true },
      ]}
      onSelect={(value) =>
        value === 'names'
          ? showNames(names === 'original' ? 'better' : 'original')
          : value === 'asc' || value === 'desc'
            ? set({ ...sort, order: value })
            : value !== sort.key && set({ key: value as SortKey, order: SORTS[value as SortKey].first })
      }
    >
      <span className="sr-only">Sort by </span>
      {words.label}
      <Arrow size={15} aria-label={words[sort.order]} />
    </Menu>
  );
}

function download(space: Space, file: Listed) {
  const link = document.createElement('a');
  link.href = versionContentUrl(file.id, file.current_version_id!, space.site.slug);
  link.download = file.name;
  link.click();
}
/** The folder itself, also at the top of a space that opens in a view. */
const folderHref = (space: Space, id: string) => (id === ROOT_FOLDER_ID ? viewHref(space, FOLDERS_VIEW) : url(space, 'folder', id));
const hrefOf = (space: Space, row: Row) => url(space, isFolder(row) ? 'folder' : 'file', row.id);
const icon = { size: 16, 'aria-hidden': true } as const;

function ChangeNote({ changes, row }: { changes: Changes; row: Row }) {
  const note = changeNote(changes.quiet(changes.of(row.id)) ? undefined : changes.of(row.id));
  return note ? <small className="change-note">{note}</small> : null;
}
function useMedia(media: string) {
  const [matches, set] = useState(() => matchMedia(media).matches);
  useEffect(() => {
    const query = matchMedia(media);
    const change = () => set(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, [media]);
  return matches;
}

const READ_ONLY = 'canopy.v2.read-only';
function readOnly(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(READ_ONLY) ?? '[]');
    return Array.isArray(list) ? list.filter((slug) => typeof slug === 'string') : [];
  } catch {
    return [];
  }
}
/**
 * Whether the list has boxes to tick. The list can be on screen before the space has said what may be done
 * in it, and a column that came then would push every name aside. So it is there from the start, unless
 * nothing could be picked in this space the last time. What is ticked meanwhile can only be done once known.
 */
function useBoxes(slug: string, known: boolean, pick: boolean) {
  const [before] = useState(() => !readOnly().includes(slug));
  useEffect(() => {
    if (!known) return;
    const was = readOnly();
    if (was.includes(slug) !== pick) return;
    try {
      localStorage.setItem(READ_ONLY, JSON.stringify(pick ? was.filter((one) => one !== slug) : [...was, slug]));
    } catch {
      /* storage unavailable: the column may come and go once */
    }
  }, [slug, known, pick]);
  return known ? pick : before;
}

/** One level as a paged read: the folders first, page by page, then the files. Each is ordered by the server. */
function levelSource(
  space: Space,
  folderId: string,
  names: 'better' | 'original',
  // "Load more" is followed on a source that never read, so the order comes with it.
  initial: Sort,
  leaving: (id: string) => boolean,
): TableSource<Row, SortKey> {
  const client = space.client();
  const queue = queueOf(space);
  // What was asked for is drawn here too, as it is on the page's own lists.
  // Counted before each read is asked, so a change answered since is drawn until the read is as new as it.
  const staying = <P extends { entries: Listed[] }>(page: P, by: Sort, asOf: number) => ({
    ...page,
    entries: queue.files(folderId, page.entries.filter((file) => !leaving(file.id)), by, asOf, names),
  });
  const files = async (sort: Sort, asOf: number) =>
    staying(await client.listFolder({ folderId, limit: SIZE, ...asked(sort), names }), sort, asOf);
  let sort = initial;
  const after = (kind: 'folders' | 'files', next: string | null) => next && `${kind} ${next}`;
  return {
    async read(query) {
      sort = { key: query.sort ?? 'name', order: query.order };
      const asOf = space.saveVersion;
      const [folders, first] = await Promise.all([
        client.listFolders({ folderId, limit: SIZE, sort: 'name', order: folderOrder(sort) }),
        files(sort, asOf),
      ]);
      const named = queue.folders(folderId, folders.entries, folderOrder(sort), asOf);
      return folders.next
        ? { entries: named, next: after('folders', folders.next), total: null }
        : { entries: [...named, ...first.entries], next: after('files', first.next), total: null };
    },
    async follow(cursor) {
      const [kind, next] = [cursor.slice(0, cursor.indexOf(' ')), cursor.slice(cursor.indexOf(' ') + 1)];
      const asOf = space.saveVersion;
      const page = await client.follow<Row>(next);
      page.entries =
        kind === 'files'
          ? (queue.files(folderId, (page.entries as Listed[]).filter((row) => !leaving(row.id)), sort, asOf, names) as Row[])
          : (queue.folders(folderId, page.entries as never, folderOrder(sort), asOf) as Row[]);
      if (kind === 'files' || page.next)
        return { entries: page.entries, next: after(kind as 'folders' | 'files', page.next), total: null };
      const first = await files(sort, asOf);
      return { entries: [...page.entries, ...first.entries], next: after('files', first.next), total: null };
    },
  };
}

/**
 * A folder's contents in `<sub-entity-table>`: folders before files, folders opening in place, selection,
 * a row menu, and moving by drag. The element owns the grid, its keyboard and the gestures; what they
 * mean is here.
 *
 * The open folder's rows are the live reads v2 has, and the element is served from them a page at a time.
 * A folder opened in place is read directly, and read again whenever the list is.
 */
export function List(props: ListProps) {
  // The element, the selection and an open dialog hold rows of their own. Where those came from this
  // browser's copy and it was taken away, the list starts over without them.
  const copy = useRef<number>(undefined);
  const round = useRef(0);
  if (copy.current !== undefined && copy.current !== props.space.losses) {
    copy.current = undefined;
    round.current++;
  }
  return <Level key={round.current} {...props} copy={copy} />;
}
type ListProps = {
  space: Space;
  folderId: string;
  label: string;
  can: Abilities;
  changes: Changes;
  /** What the space's files come from, where they come from somewhere. */
  from?: string;
  /** What may be done here is known, or cannot be found out. */
  known: boolean;
  emptyText: string;
  /** Files from anywhere in the space, all of them here already, instead of what is in the folder. */
  of?: { files?: (Listed & { folder_path: string })[]; loading: boolean; error?: string };
  /** What stands in the row above the list, before the order. */
  tools?: ReactNode;
};
function Level({ space, folderId, label, can, changes, from, emptyText, known: canKnown, of, tools, copy }: ListProps & { copy: RefObject<number | undefined> }) {
  const table = useRef<Table>(null);
  const names = useContext(NameModeContext);
  const touch = useTouch();
  const narrow = useMedia('(max-width: 690px)');
  const [sort, setOrder] = useState(readSort);
  const setSort = (next: Sort) => {
    setOrder(next);
    saveSort(next);
  };
  const folders = usePaged(
    space,
    reads.listFolders({ folderId, limit: SIZE, sort: 'name', order: folderOrder(sort) }),
    !of,
  );
  const inFolder = usePaged(space, reads.listFolder({ folderId, limit: SIZE, ...asked(sort), names }), !of);
  const gathered = useMemo(() => of?.files && sorted([...of.files], sort, names), [of?.files, sort, names]);
  const files: Omit<typeof inFolder, 'rows'> & { rows?: Listed[] } = of ? { ...inFolder, rows: gathered, loading: of.loading, error: of.error } : inFolder;
  const fromCopy = folders.cached ?? files.cached;
  // Kept once set: a dialog, a selection or a menu can hold a row of the copy after the list has answered.
  useLayoutEffect(() => {
    if (fromCopy !== undefined) copy.current = fromCopy;
  }, [fromCopy]);
  // A file on its way out is off the list at once, and back if it is kept after all.
  const undo = useUndo();
  const leaving = (id: string) => undo.hidden(space, id) || changes.leaving(id);
  const isLeaving = useRef(leaving);
  isLeaving.current = leaving;
  // Every row that has been on screen: a closed folder's rows can still be selected, and dragged.
  const [known] = useState(() => new Map<string, Row>());
  const gone = [...(files.rows ?? []).map((file) => file.id), ...known.keys()].filter(leaving).sort().join(' ');
  // Files follow the last folder.
  const rows = useMemo<Row[]>(
    () => [...(folders.rows ?? []), ...(folders.hasMore ? [] : (files.rows ?? []).filter((file) => !isLeaving.current(file.id)))],
    [folders.rows, files.rows, folders.hasMore, gone],
  );
  const settled = !folders.loading && !files.loading;
  const more = folders.hasMore || files.hasMore;
  const idle = settled && !folders.paging && !files.paging;
  const tag = sort.key + sort.order + names;
  const latest = useRef({ rows, settled, more, idle, tag, deeper: () => {} });
  const waiting = useRef<{ tag: string; ready: () => boolean; done: () => void }[]>([]);
  // Rows the element is appending as a deeper page, so it does not read the whole list again for them.
  const served = useRef<Row[]>(undefined);
  useLayoutEffect(() => {
    latest.current = { rows, settled, more, idle, tag, deeper: folders.hasMore ? folders.more : files.more };
    waiting.current = waiting.current.filter((wait) => {
      // A question nobody asks any more is never answered.
      if (wait.tag !== tag) return false;
      if (!wait.ready()) return true;
      wait.done();
      return false;
    });
  });

  const source = useMemo<TableSource<Row, SortKey>>(() => {
    const slice = (from: number): Page<Row> => {
      const { rows, more } = latest.current;
      const entries = rows.slice(from, from + SIZE);
      const end = from + entries.length;
      return { entries, next: end < rows.length || more ? String(end) : null, total: null };
    };
    const until = (ready: () => boolean) => new Promise<void>((done) => waiting.current.push({ tag, ready, done }));
    return {
      async read(query: TableQuery<SortKey>) {
        // A header press asks the old source for the new order first; a new source answers that.
        if (query.sort !== sort.key || query.order !== sort.order) return new Promise<never>(() => {});
        if (!(latest.current.tag === tag && latest.current.settled)) await until(() => latest.current.settled);
        return slice(0);
      },
      async follow(next) {
        const from = Number(next);
        if (from >= latest.current.rows.length && latest.current.more) {
          latest.current.deeper();
          await until(() => {
            const { rows, idle } = latest.current;
            const landed = rows.length > from || idle;
            // Noted here, before the effect that would read the list again for the same rows.
            if (landed) served.current = rows;
            return landed;
          });
        }
        return slice(from);
      },
    };
  }, [tag]);

  // Shown once the first answer is in, and kept from then on.
  const [started, start] = useState(false);
  useEffect(() => {
    if (settled) start(true);
  }, [settled]);

  const bySize = sort.key === 'size';
  // By the list's own width, since an open document takes some of the window's.
  const [width, measure] = useState(Infinity);
  useLayoutEffect(() => {
    const el = table.current;
    if (!started || !el) return;
    // Before the frame is drawn: squeezed names wrap, and the rows would move under a second click.
    const observer = new ResizeObserver(() => flushSync(() => el.offsetWidth && measure(el.offsetWidth)));
    measure(el.offsetWidth || Infinity);
    observer.observe(el);
    return () => observer.disconnect();
  }, [started]);
  const single = narrow || width < 560;
  const wide = !single && width >= 720;
  const [cells, setCells] = useState(new Map<string, { cell: HTMLElement; column: ColumnKey; row: Row }>());
  const columns = useMemo<Column<Row, SortKey>[]>(() => {
    const mount = (column: ColumnKey) => (cell: HTMLElement, row: Row) => {
      const slot = cell.slot;
      const set = (row: Row) => {
        known.set(row.id, row);
        if (isFolder(row)) remember(space, [row]);
        setCells((m) => new Map(m).set(slot, { cell, column, row }));
      };
      set(row);
      return {
        update: set,
        unmount: () =>
          setCells((m) => {
            const next = new Map(m);
            next.delete(slot);
            return next;
          }),
      };
    };
    return [
      { key: 'name', label: 'Name', value: (r) => r.name, sort: 'name', priority: 1, mount: mount('name') },
      // Where there is room for one, it is the date, or the size when the list is ordered by it.
      ...(!wide
        ? []
        : [{ key: 'added', label: 'Added by', value: () => '', priority: 3 as const, width: '10rem', mount: mount('added') }]),
      ...(single && bySize
        ? []
        : [
            {
              key: 'modified',
              label: 'Modified',
              value: (r: Row) => ('updated_at' in r ? r.updated_at : ''),
              sort: 'updated_at' as const,
              priority: 1 as const,
              width: narrow ? '4rem' : '7rem',
              align: 'end' as const,
              mount: mount('modified'),
            },
          ]),
      ...(single && !bySize
        ? []
        : [
            {
              key: 'size',
              label: 'Size',
              value: () => '',
              sort: 'size' as const,
              priority: bySize ? (1 as const) : (2 as const),
              width: narrow ? '4rem' : '5.5rem',
              align: 'end' as const,
              mount: mount('size'),
            },
          ]),
      { key: 'actions', label: '', value: () => '', priority: 1, width: narrow ? '2rem' : '2.75rem', mount: mount('actions') },
    ];
  }, [narrow, single, wide, bySize]);

  // A file opens in the panel beside the list, to be stepped from there to the others at this level.
  const panel = useDocPanel()!;
  const active = useActive();
  const slug = space.site.slug;
  const openId = panel.target?.space === slug ? panel.target.fileId : null;
  // The panel takes its room in this same commit, so the columns fit what is left before anything else is clicked.
  useLayoutEffect(() => {
    if (table.current?.offsetWidth) measure(table.current.offsetWidth);
  }, [openId]);
  const docs = useMemo<DocSource[]>(
    () => rows.filter((row) => !isFolder(row) && !isPending(row.id)).map((row) => ({ space: slug, fileId: row.id, listed: true })),
    [rows, slug],
  );
  useEffect(() => {
    if (active) panel.offer(docs);
  }, [active, docs, openId]);
  /** The row's own element, to give focus back to when the panel closes. */
  const rowElement = (id: string) => {
    for (const [slot, { row, column }] of cells)
      if (row.id === id && column === 'name')
        return table.current?.shadowRoot?.querySelector(`slot[name="${slot}"]`)?.closest('tr') ?? null;
    return null;
  };
  const openRow = (row: Row, from = rowElement(row.id)) => {
    if (isFolder(row)) return navigate(hrefOf(space, row));
    // A file that is still on its way has nothing to open yet.
    if (isPending(row.id)) return;
    const source = { space: slug, fileId: row.id, listed: true };
    panel.open(source, docs.some((d) => d.fileId === row.id) ? docs : [source], from);
  };

  const [selection, setSelection] = useState<string[]>([]);
  // One row ticked by its box is worth acting on; one picked by a click may only be on the way to another.
  const byBox = useRef(false);
  const [ticked, setTicked] = useState(false);
  const select = (keys: string[]) => {
    if (table.current) table.current.selection = keys;
    setSelection(keys);
  };
  const chosen = new Set(selection);
  // A selected folder takes what is in it along.
  const selected = topmost(
    selection.flatMap((id) => (leaving(id) || isPending(id) ? [] : (known.get(id) ?? []))),
    known,
  );
  const foldersChosen = selected.some(isFolder);

  const queue = queueOf(space);
  // Each goes at once, one after another to the storage. What is refused is back where it was, and says why.
  const moveTo = (what: Row[], id: string, path: string) => {
    for (const row of what) if (parentOf(row) !== id && !isPending(row.id)) void queue.ask(moveItem(row, { id, path }));
    select([]);
  };
  const trash = (what: Row[], seen: Parameters<typeof deleteForGood>[2] = new Map()) => {
    for (const row of what)
      void queue.ask(
        takeAway(row, can.elsewhere ? (client) => deleteForGood(client, row, seen) : (client) => client.trashFile({ fileId: row.id }), !!can.elsewhere),
      );
    select([]);
  };

  const under = useUnder();
  const dialog = useDialog();
  const [subject, setSubject] = useState<Row>();
  const [many, setMany] = useState<{ mode: 'move' | 'trash'; items: Row[] }>();
  const [point, setPoint] = useState<{ row: Row; x: number; y: number; from: HTMLElement }>();

  const pick = can.move || can.trash;
  const boxes = useBoxes(slug, canKnown, pick);
  const most = can.limits?.deleteItems ?? Infinity;
  // Why a selection can't go in one delete, where it can't.
  const tooMuch = !can.trash
    ? ''
    : foldersChosen && !can.trashFolder
      ? 'Folders cannot be moved to trash.'
      : selected.length > most
        ? `Up to ${most} items can be deleted at once.`
        : '';
  const nameOf = (row: Row) => (isFolder(row) ? row.name : shownName(row, names));
  const several = (row: Row) => pick && selected.length > 1 && chosen.has(row.id);
  function menuFor(row: Row): MenuItem[] {
    if (several(row))
      return [
        ...(can.move
          ? [{ value: 'move-all', label: `Move ${selected.length} items`, icon: <FolderInput {...icon} />, keys: 'M' }]
          : []),
        ...(can.trash && !(foldersChosen && !can.trashFolder)
          ? [
              {
                value: 'trash-all',
                label: can.elsewhere
                  ? `Delete ${selected.length} items${tooMuch ? ` (up to ${most} at once)` : ''}`
                  : `Move ${selected.length} items to trash`,
                icon: <Trash2 {...icon} />,
                disabled: !!tooMuch,
                keys: 'Delete',
                danger: true,
                divided: true,
              },
            ]
          : []),
      ];
    // Not made yet: it can be looked into, and nothing else is done to it.
    if (isPending(row.id)) return isFolder(row) ? [{ value: 'open', label: 'Open', icon: <FolderOpen {...icon} /> }] : [];
    const [first, ...rest] = changeItems(can, !isFolder(row), changes.busy(row.id), [
      // A copy Canopy holds. What is only at the source is opened first.
      ...(!isFolder(row) && row.current_version_id ? [{ value: 'download', label: 'Download', icon: <Download {...icon} />, quick: true }] : []),
      accessItem,
    ]);
    const apart = !isFolder(row) && of;
    return [
      { value: 'open', label: 'Open', icon: <FolderOpen {...icon} />, keys: 'Enter' },
      { value: 'tab', label: 'Open in new tab', icon: <ExternalLink {...icon} /> },
      ...(apart ? [{ value: 'there', label: 'Go to its folder', icon: <FolderInput {...icon} /> }] : []),
      ...(isFolder(row) && can.create ? [{ value: 'new', label: 'New folder inside', icon: <FolderPlus {...icon} /> }] : []),
      ...(first ? [{ ...first, divided: true }, ...rest] : []),
    ];
  }
  function act(action: string, row: Row, from: HTMLElement | null) {
    if (action === 'open') openRow(row);
    else if (action === 'tab') window.open(hrefOf(space, row), '_blank', 'noopener');
    else if (action === 'there' && !isFolder(row)) navigate(folderHref(space, row.folder_id));
    else if (action === 'download' && !isFolder(row)) download(space, row);
    else if (action === 'move-all') setMany({ mode: 'move', items: selected });
    else if (action === 'trash-all') setMany({ mode: 'trash', items: selected });
    else {
      setSubject(row);
      dialog.open(action as Mode, from);
    }
  }
  const rowAt = (line: HTMLTableRowElement) => {
    for (const [slot, { row, column }] of cells) if (column === 'name' && line.querySelector(`slot[name="${slot}"]`)) return row;
    return undefined;
  };
  const now = { can, moveTo, setSort, sort, openRow, openId, panel, touch, select, selected: selection.length, rowAt, menuFor, act };
  const events = useRef(now);
  events.current = now;

  // The header cycles up, down and off. Here Name starts up, Modified starts newest first, and neither is ever off.
  const refocus = useRef(false);
  useEffect(() => {
    if (!started) return;
    const el = table.current!;
    const detail = <T,>(event: Event) => (event as CustomEvent<T>).detail;
    const open = (event: Event) => events.current.openRow(detail<{ row: Row }>(event).row);
    const on: Record<string, (event: Event) => void> = {
      'sub-selection-change': (e) => {
        setTicked(byBox.current);
        setSelection(detail<{ keys: string[] }>(e).keys);
      },
      'sub-row-open': open,
      // A tap opens. With a pointer, a click on the row picks it, and with the panel open shows it there too.
      'sub-row-click': (e) => {
        const { row } = detail<{ row: Row }>(e);
        if (events.current.touch || (events.current.openId && !isFolder(row))) events.current.openRow(row);
      },
      'sub-row-contextmenu': (e) => {
        const { row, x, y, originalEvent } = detail<{ row: Row; x: number; y: number; originalEvent: MouseEvent }>(e);
        e.preventDefault();
        setPoint({ row, x, y, from: originalEvent.currentTarget as HTMLElement });
      },
      'sub-row-dragstart': (e) => {
        const { rows, dataTransfer } = detail<{ rows: Row[]; dataTransfer: DataTransfer | null }>(e);
        // Not "Files", so the drop-to-upload overlay stays away.
        dataTransfer?.setData('application/x-canopy-file', rows.map((r) => r.id).join(','));
        if (dataTransfer) dataTransfer.effectAllowed = 'move';
      },
      'sub-row-drop': (e) => {
        const { target, dragged } = detail<{ target: Row; dragged: Row[] }>(e);
        if (!events.current.can.move || !isFolder(target) || !takes(target, dragged)) return;
        void events.current.moveTo(topmost(dragged, known), target.id, target.path);
      },
      'sub-query-change': (e) => {
        const { query } = detail<{ query: TableQuery<SortKey> }>(e);
        const now = events.current.sort;
        const key = query.sort ?? now.key;
        refocus.current = !!el.shadowRoot?.activeElement?.matches('.sort');
        events.current.setSort({
          key,
          order: key === now.key ? (now.order === 'asc' ? 'desc' : 'asc') : SORTS[key].first,
        });
      },
    };
    // How the next change of selection was made, noted before the element makes it.
    const clicked = (e: Event) => {
      byBox.current = e.composedPath().some((n) => (n as Element).tagName === 'WA-CHECKBOX');
    };
    const keyed = (e: KeyboardEvent) => {
      byBox.current = e.key === ' ';
      const line = e.composedPath().find((n) => n instanceof HTMLTableRowElement);
      const row = line && events.current.rowAt(line as HTMLTableRowElement);
      // Enter and the arrows are the element's own.
      const choice = row && e.key !== 'Enter' && pressed(events.current.menuFor(row), e);
      if (choice) {
        e.preventDefault();
        e.stopPropagation();
        return events.current.act(choice.value, row, line as HTMLTableRowElement);
      }
      // Escape closes the panel at once from a row, though that row is also the one selected.
      const { panel, openId, selected, select } = events.current;
      if (e.key !== 'Escape' || !openId) return;
      const path = e.composedPath();
      const onRow = path[0] instanceof HTMLTableRowElement;
      // Several picked are cleared first. The element does that from a row, but not from a row's checkbox.
      const onBox = path.some((n) => (n as Element).tagName === 'WA-CHECKBOX');
      if (selected > 1 ? !onBox : !onRow) return;
      e.preventDefault();
      e.stopPropagation();
      if (selected > 1) select([]);
      else panel.close();
    };
    el.addEventListener('click', clicked, true);
    el.addEventListener('keydown', keyed, true);
    // Plain clicks are not held back to see whether a second one follows: both show the same document.
    el.doubleClickMs = 0;
    for (const [type, handler] of Object.entries(on)) el.addEventListener(type, handler);
    el.rowRank = (row) => (isFolder(row) ? 0 : 1);
    el.canExpand = (row) => isFolder(row) && !isPending(row.id);
    el.canDrop = takes;
    el.dragLabel = (rows) => (rows.length === 1 ? rows[0]!.name : `${rows.length} items`);
    el.selection = [];
    return () => {
      el.removeEventListener('click', clicked, true);
      el.removeEventListener('keydown', keyed, true);
      for (const [type, handler] of Object.entries(on)) el.removeEventListener(type, handler);
    };
  }, [started]);

  // The element's mark for an open row. No detail is drawn with it.
  useEffect(() => {
    if (started) table.current!.expanded = openId;
  }, [started, openId]);
  useEffect(() => {
    if (started) table.current!.columns = columns;
  }, [started, columns]);
  useEffect(() => {
    if (!started) return;
    const el = table.current!;
    el.labels = { empty: 'Empty folder' };
    el.childrenOf = (folder) => levelSource(space, folder.id, names, sort, (id) => isLeaving.current(id));
    el.query = { sort: sort.key, order: sort.order };
    el.source = source;
    if (!refocus.current) return;
    refocus.current = false;
    // The new order draws its headers afresh, so focus goes back to the one that was pressed.
    void source.read({ sort: sort.key, order: sort.order } as TableQuery<SortKey>).then(async () => {
      await el.updateComplete;
      setTimeout(() => {
        const direction = sort.order === 'asc' ? 'ascending' : 'descending';
        el.shadowRoot?.querySelector<HTMLElement>(`th[aria-sort="${direction}"] button`)?.focus();
      });
    });
  }, [started, source]);

  // The list was read again, or something here was saved: the element reads again, open folders included.
  const saves = useRef(space.saveVersion);
  const drawing = queueOf(space).signature();
  const drawn = useRef(drawing);
  const first = useRef(true);
  useEffect(() => {
    if (!started) return;
    if (first.current) {
      first.current = false;
      return;
    }
    const saved = saves.current !== space.saveVersion;
    saves.current = space.saveVersion;
    // What was asked for is drawn on the folders opened in place too, which only a reload reads again.
    const drew = drawn.current !== drawing;
    drawn.current = drawing;
    if (!saved && !drew && served.current === rows) return;
    const el = table.current;
    if (el) void el.updateComplete.then(() => el.reload());
  }, [started, rows, space.saveVersion, drawing]);

  const failed = !!(folders.error || files.error);
  const bar = pick && selected.length >= (touch || ticked ? 1 : 2);

  return (
    <>
      <ReadError space={space} name="Folders" error={folders.error} />
      <ReadError space={space} name="Files" error={files.error} />
      {(!started || !!rows.length || tools) && (
        <div className="list-tools">
          {tools}
          {(!started || !!rows.length) && <SortMenu sort={sort} set={setSort} />}
        </div>
      )}
      {!started && (
        <Loading as="folder" rows={6}>Loading folder…</Loading>
      )}
      {started && (
        <sub-entity-table
          ref={table as never}
          className="documents-table"
          hidden={(failed && !rows.length) || undefined}
          label={label}
          paging="scroll"
          selectable={boxes || undefined}
          row-select={!touch || undefined}
          row-open={!touch || undefined}
          row-click
          // A finger held on a row asks for its menu, where Move is.
          row-draggable={(can.move && !touch) || undefined}
        >
          <p slot="empty">{failed ? '' : emptyText}</p>
        </sub-entity-table>
      )}
      {bar && (
        <div className="selection-bar" ref={under}>
          <strong>{selected.length} selected</strong>
          {can.move && (
            <wa-button size="small" onClick={() => setMany({ mode: 'move', items: selected })}>
              Move
            </wa-button>
          )}
          {can.trash && (
            <wa-button size="small" disabled={!!tooMuch || undefined} onClick={() => setMany({ mode: 'trash', items: selected })}>
              {trashLabel(can)}
            </wa-button>
          )}
          <wa-button size="small" appearance="plain" onClick={() => select([])}>
            Clear selection
          </wa-button>
          {tooMuch && <small>{tooMuch}</small>}
        </div>
      )}
      {[...cells.entries()].map(([slot, { cell, column, row }]) =>
        createPortal(
          column === 'name' ? (
            <div className="item-name" draggable={(can.move && !touch) || undefined}>
              {isFolder(row) ? (
                <FolderName href={hrefOf(space, row)}>
                  <FolderIcon />
                  <span className="grow">
                    <strong>{row.name}</strong>
                    <ChangeNote changes={changes} row={row} />
                  </span>
                </FolderName>
              ) : (
                isPending(row.id) ? (
                  // On its way: shown where it will be, and opened once it is there.
                  <span className="pending-file" data-pending>
                    <DocumentIcon name={row.name} />
                    <Names file={row} />
                  </span>
                ) : (
                  <DocLink space={space} source={{ fileId: row.id, listed: true }} sources={docs} current={row.id === openId}>
                    <DocumentIcon name={row.name} mime={'mime' in row ? (row.mime as string | null) : null} />
                    <Names file={row}>
                      {of && 'folder_path' in row && !!row.folder_path && <small className="item-folder">{String(row.folder_path)}</small>}
                      <ChangeNote changes={changes} row={row} />
                    </Names>
                  </DocLink>
                )
              )}
            </div>
          ) : column === 'added' ? (
            <span className="item-by" draggable={(can.move && !touch) || undefined}>
              {isFolder(row) ? '' : addedBy(row, space.viewer, from)}
            </span>
          ) : column === 'size' ? (
            <span className="item-when" draggable={(can.move && !touch) || undefined}>
              {isFolder(row) ? '' : humanSize(row.size)}
            </span>
          ) : column === 'modified' ? (
            <span className="item-when" draggable={(can.move && !touch) || undefined}>
              {'updated_at' in row && !isFolder(row) ? displayDate(row.updated_at) : ''}
            </span>
          ) : (
            menuFor(row).length > 0 && (
              <Menu
                items={menuFor(row)}
                about={several(row) ? `${selected.length} items` : nameOf(row)}
                appearance="plain"
                onSelect={(action, trigger) => act(action, row, trigger)}
              >
                <MoreHorizontal {...icon} />
                <span className="sr-only">Actions for {row.name}</span>
              </Menu>
            )
          ),
          cell,
          slot,
        ),
      )}
      {point && (
        <PointMenu
          key={`${point.row.id} ${point.x} ${point.y}`}
          items={menuFor(point.row)}
          at={point}
          label={'Actions for ' + point.row.name}
          about={several(point.row) ? `${selected.length} items` : nameOf(point.row)}
          onSelect={(action) => act(action, point.row, point.from)}
          onClose={() => {
            setPoint(undefined);
            giveBack(point.from);
          }}
        />
      )}
      {subject && <Dialogs space={space} item={subject} can={can} mode={dialog.mode} close={dialog.close} />}
      {many?.mode === 'move' && (
        <MoveMany
          space={space}
          items={many.items}
          can={can}
          close={() => setMany(undefined)}
          move={(id, path) => {
            setMany(undefined);
            void moveTo(many.items, id, path);
          }}
        />
      )}
      {many?.mode === 'trash' && can.elsewhere && (
        <Delete
          space={space}
          items={many.items}
          close={() => setMany(undefined)}
          confirm={(seen) => {
            setMany(undefined);
            void trash(many.items, seen);
          }}
        />
      )}
      {many?.mode === 'trash' && !can.elsewhere && (
        <TrashMany
          space={space}
          items={many.items}
          close={() => setMany(undefined)}
          trash={() => {
            setMany(undefined);
            void trash(many.items);
          }}
        />
      )}
    </>
  );
}
