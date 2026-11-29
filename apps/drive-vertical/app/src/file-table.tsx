import { useContext, useRef, useState, useLayoutEffect, type ReactNode, type KeyboardEvent } from "react";
import { nameHint, useNameMode } from './names';
import { ShownName } from './shown-name';
import type { FileItem } from './items';
import { AiLabelContext, EntityExtractionContext, FIND_ENTITIES, isReprocess, LABEL_WITH_AI, RELABEL_WITH_AI, REPROCESS } from './ai-label';
import { SearchHighlight } from "./search-highlight";
import { FileIcon } from './file-icon';
import { isPlaceholder } from './pending-writes';
import { SavingMark } from './save-status';
import { FileList, type FolderTree } from './file-list';
import { Checkbox } from "@canopy/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@canopy/ui";
import { Skeleton } from "@canopy/ui";
import { Icon } from "@canopy/ui";
import { cn } from "@canopy/ui";
import type { FileKind } from './items';

export interface PluginMenuItem {
  pluginId: string;
  label: string;
  icon?: string;
}

/** No `shared` here yet: the column went with sharing, which has no operations. */
/** No `size`: a folder listing does not carry one, so the column is not rendered. */
export type SortKey = "name" | "modified";
export interface SortState {
  key: SortKey;
  dir: "asc" | "desc";
}

interface FileTableProps {
  files: FileItem[];
  searchQuery?: string;
  selection: Set<string>;
  onSelectionChange: (s: Set<string>) => void;
  onOpen: (f: FileItem) => void;
  sort: SortState;
  onSort: (key: SortKey) => void;
  view: "list" | "grid";
  onAction: (action: string, f: FileItem) => void;
  /** Drop a dragged file into a folder. Both items come from this table. */
  onMove?: (file: FileItem, folder: FileItem) => void;
  pluginMenuItems: (kind: FileKind) => PluginMenuItem[];
  /** When a preview is docked open beside the list, a plain click swaps it to the
   *  clicked file (Drive/Finder-style) instead of waiting for a double-click. */
  previewOpen?: boolean;
  /** A cold load is in flight. With nothing cached to show yet, render skeleton
   *  placeholders instead of an empty table (gated on `files.length === 0`, so a
   *  background re-sync over already-listed files never flashes the skeleton). */
  loading?: boolean;
  /** Saved file copies may be opened, but mutations are unavailable. */
  readOnly?: boolean;
  trashed?: boolean;
  /** The space mirrors an a3doc folder, which can't rename, move or delete. */
  mirrored?: boolean;
  /** The view owns the reason its result is empty and the useful next action. */
  empty?: ReactNode;
  /** Folders open in place in the list view, read through this. */
  tree?: FolderTree;
}

// Varied bar widths so skeleton rows/cards read as real names, not a grid of equals.
const SKELETON_NAME_W = ["w-40", "w-56", "w-32", "w-48", "w-64", "w-36", "w-52", "w-44"];

function FileTableSkeleton({ view }: { view: "list" | "grid" }) {
  if (view === "grid") {
    return (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3" aria-hidden>
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} className="flex flex-col gap-2.5 rounded-lg border p-3.5">
            <Skeleton className="size-[38px] rounded-lg" />
            <Skeleton className={cn("h-3.5", SKELETON_NAME_W[i % SKELETON_NAME_W.length])} />
            <div className="flex items-center justify-between">
              <Skeleton className="h-3 w-12" />
              <Skeleton className="size-5 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-lg border" aria-hidden>
      <table className="w-full border-collapse text-[14px]">
        <thead>
          <tr className="border-b bg-muted/40">
            <th className="w-9 px-3 py-2.5" />
            {COLUMNS.map((col) => (
              <th key={col.key} className={cn("px-3 py-2.5", col.className)}>
                <span className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">
                  {col.label}
                </span>
              </th>
            ))}
            <th className="w-10" />
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: 8 }).map((_, i) => (
            <tr key={i} className="border-t" style={{ height: "var(--row-h)" }}>
              <td className="px-3">
                <Skeleton className="size-4 rounded" />
              </td>
              <td className="px-3">
                <div className="flex items-center gap-3">
                  <Skeleton className="size-7 rounded" />
                  <Skeleton className={cn("h-3.5", SKELETON_NAME_W[i % SKELETON_NAME_W.length])} />
                </div>
              </td>
              <td className="hidden px-3 md:table-cell">
                <Skeleton className="h-3.5 w-16" />
              </td>
              <td className="px-2"><Skeleton className="size-5 rounded" /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A folder in this space — a valid move destination.
 *
 * The portal tested `id.startsWith("folder:")` because its folder rows were synthetic,
 * keyed by path, and that also excluded its cross-space rows (space mounts, "shared with
 * me"). A scope's folders are ordinary entities with ULIDs and there is nothing
 * cross-space in a listing, so the prefix test rejected every folder and took
 * drag-to-move with it.
 */
const isFolderDropTarget = (f: FileItem) => f.isFolder;

const COLUMNS: { key: SortKey; label: string; className: string }[] = [
  { key: "name", label: "Name", className: "" },
  { key: "modified", label: "Modified", className: "hidden w-[124px] md:table-cell" },
];

/**
 * What the menus offer, per row — and nothing beyond what `onAction` can perform.
 *
 * `Share` came across with the component for every row; a folder cannot be downloaded or
 * trashed either, so those are file-only. The rule is the same one the rest of this UI
 * follows: an item that does nothing is worse than an item that is absent.
 *
 * The AI items (`isReprocess`) are drawn under a "Reprocess" submenu by `ActionMenuItems`,
 * and only where the space turned the feature on: anywhere else they would do nothing. A
 * mirrored space offers them too — its tree is the source's, but a file's label, description
 * and category are the space's own, and its synced files are labelled like any other.
 */
export function actionsFor(file: FileItem, readOnly = false, trashed = false, mirrored = false, aiLabel = false, aiExtract = false): string[] {
  // A row the server does not know yet has nothing it can be asked to do.
  if (isPlaceholder(file.id)) return [];
  if (readOnly) return ['Open'];
  const ai = [
    ...(aiLabel ? (file.isFolder ? [LABEL_WITH_AI, RELABEL_WITH_AI] : [LABEL_WITH_AI]) : []),
    ...(aiExtract ? [FIND_ENTITIES] : []),
  ];
  if (mirrored) return trashed ? [] : file.isFolder ? ['Open', 'Share', ...ai] : ['Open', 'Download', ...ai];
  if (trashed) return ['Restore'];
  // Share is a FOLDER action and only a folder action: a grant narrows onto a folder and
  // reaches what is under it, so there is no such thing as sharing one file here.
  return file.isFolder
    ? ['Open', 'Share', 'Rename', 'Move', ...ai]
    : ['Open', 'Download', 'Rename', 'Move', ...ai, 'Delete'];
}

/**
 * A row's menu entries, in `actions` order: the AI ones gathered under one "Reprocess"
 * submenu where the first of them stands, so Delete stays last. Every row menu draws
 * through this — the table's, the list's and its right-click menu — so they never differ.
 */
export function ActionMenuItems({ actions, onSelect }: { actions: readonly string[]; onSelect: (action: string) => void }) {
  const item = (a: string) => (
    <DropdownMenuItem key={a} variant={a === 'Delete' ? 'destructive' : undefined} onSelect={() => onSelect(a)}>
      {a}
    </DropdownMenuItem>
  );
  const ai = actions.filter(isReprocess);
  const entries: ReactNode[] = [];
  for (const a of actions) {
    if (!isReprocess(a)) entries.push(item(a));
    else if (a === ai[0]) {
      entries.push(
        <DropdownMenuSub key={REPROCESS}>
          <DropdownMenuSubTrigger>
            <Icon name="sparkles" size={15} />
            {REPROCESS}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">{ai.map(item)}</DropdownMenuSubContent>
        </DropdownMenuSub>,
      );
    }
  }
  return <>{entries}</>;
}

function RowActions({ file, onAction, readOnly, trashed, mirrored }: { file: FileItem; onAction: (action: string, f: FileItem) => void; readOnly: boolean; trashed?: boolean; mirrored?: boolean }) {
  const actions = actionsFor(file, readOnly, trashed, mirrored, useContext(AiLabelContext), useContext(EntityExtractionContext));
  if (actions.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          onClick={(e) => e.stopPropagation()}
          aria-label={`Actions for ${file.name}`}
          className="grid size-7 place-items-center rounded-md text-muted-foreground opacity-100 transition-opacity hover:bg-accent md:opacity-0 md:group-hover:opacity-100 data-[state=open]:opacity-100"
        >
          <Icon name="more" size={16} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44" onClick={(e) => e.stopPropagation()}>
        <ActionMenuItems actions={actions} onSelect={(a) => onAction(a, file)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function FileTable({
  searchQuery,
  files,
  selection,
  onSelectionChange,
  onOpen,
  sort,
  onSort,
  view,
  onAction,
  onMove,
  pluginMenuItems,
  previewOpen = false,
  loading = false,
  readOnly = false,
  trashed = false,
  mirrored = false,
  empty,
  tree,
}: FileTableProps) {
  const names = useNameMode();
  const lastIndex = useRef<number | null>(null);
  // Internal file→folder drag-and-drop. The dragged file is held in a ref;
  // the folder currently under the cursor is tracked in state for the highlight.
  const dragged = useRef<FileItem | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  function canDrop(folder: FileItem): boolean {
    const f = dragged.current;
    return !!onMove && !!f && isFolderDropTarget(folder) && f.id !== folder.id
      && !(f.isFolder && folder.path?.startsWith(`${f.path}/`));
  }

  function dragHandlers(f: FileItem) {
    if (!onMove) return {};
    return {
      draggable: true,
      onDragStart: (e: React.DragEvent) => {
        dragged.current = f;
        // A custom type marks this as an internal move so the app-level
        // "drop files to upload" overlay (which keys off "Files") stays hidden.
        e.dataTransfer.setData("application/x-canopy-file", f.id);
        e.dataTransfer.effectAllowed = "move";
      },
      onDragEnd: () => {
        dragged.current = null;
        setDragOverId(null);
      },
    };
  }

  function dropHandlers(folder: FileItem) {
    if (!onMove || !isFolderDropTarget(folder)) return {};
    return {
      onDragOver: (e: React.DragEvent) => {
        if (!canDrop(folder)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        setDragOverId(folder.id);
      },
      onDragLeave: () => setDragOverId((id) => (id === folder.id ? null : id)),
      onDrop: (e: React.DragEvent) => {
        const file = dragged.current;
        setDragOverId(null);
        if (!file || !canDrop(folder)) return;
        e.preventDefault();
        e.stopPropagation();
        onMove!(file, folder);
        dragged.current = null;
      },
    };
  }

  function handleRowClick(e: React.MouseEvent, index: number, id: string) {
    const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey;
    // On a phone, tapping a row opens it. Selection still has its checkbox; asking for
    // a double-tap makes the drive feel inert because that gesture zooms in browsers.
    if (plain && window.matchMedia?.('(max-width: 767px)').matches) {
      onOpen(files[index]!);
      return;
    }
    const next = new Set(selection);
    if (e.shiftKey && lastIndex.current != null) {
      const [a = 0, b = 0] = [lastIndex.current, index].sort((x, y) => x - y);
      for (let i = a; i <= b; i++) {
        const row = files[i];
        if (row) next.add(row.id);
      }
    } else if (e.metaKey || e.ctrlKey) {
      if (next.has(id)) next.delete(id);
      else next.add(id);
      lastIndex.current = index;
    } else {
      next.clear();
      next.add(id);
      lastIndex.current = index;
    }
    onSelectionChange(next);
    // With the preview docked open, a plain click swaps it to the clicked file so
    // browsing (e.g. flipping through images) is one click each. Modifier-clicks build
    // a selection, and folders still need a double-click to navigate, so leave those be.
    if (plain && previewOpen && files[index]!.kind !== "folder") onOpen(files[index]!);
  }

  const [focusedId, setFocusedId] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const ownedFocus = useRef(false);
  const previousIndex = useRef(0);
  const foundIndex = files.findIndex(file => file.id === focusedId);
  const focusedIndex = foundIndex >= 0 ? foundIndex : Math.min(previousIndex.current, Math.max(0, files.length - 1));
  useLayoutEffect(() => {
    if (foundIndex < 0 && files.length && ownedFocus.current &&
        (document.activeElement === document.body || root.current?.contains(document.activeElement))) {
      root.current?.querySelectorAll<HTMLElement>('[data-file-row]')[focusedIndex]?.focus();
    }
    previousIndex.current = focusedIndex;
  }, [files, foundIndex, focusedIndex]);
  const focusScope = { ref: root, onFocusCapture: () => { ownedFocus.current = true; },
    onBlurCapture: (event: React.FocusEvent) => { if (event.relatedTarget && !root.current?.contains(event.relatedTarget as Node)) ownedFocus.current = false; } };

  const keyboard = (index: number) => (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || event.altKey || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault(); event.stopPropagation(); onSelectionChange(new Set(files.map(file => file.id))); return;
    }
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next = index;
    const rows = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[data-file-row]');
    const columns = view === 'grid' && rows?.[0]?.offsetWidth
      ? [...rows].filter(row => row.offsetTop === rows[0]!.offsetTop).length : 1;
    if (event.key === 'ArrowDown') next += columns;
    else if (event.key === 'ArrowUp') next -= columns;
    else if (view === 'grid' && event.key === 'ArrowRight') next++;
    else if (view === 'grid' && event.key === 'ArrowLeft') next--;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = files.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); event.stopPropagation(); if (event.repeat) return;
      if (event.key === 'Enter') { if (!trashed) onOpen(files[index]!); }
      else { lastIndex.current = index; const selected = new Set(selection); const id = files[index]!.id; if (selected.has(id)) selected.delete(id); else selected.add(id); onSelectionChange(selected); }
      return;
    } else return;
    event.preventDefault(); event.stopPropagation(); next = Math.max(0, Math.min(files.length - 1, next));
    setFocusedId(files[next]!.id);
    (event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[data-file-row]')[next])?.focus();
  };
  const rowFocus = (index: number) => ({ 'data-file-row': '', tabIndex: index === focusedIndex ? 0 : -1,
    onFocus: () => setFocusedId(files[index]!.id), onKeyDown: keyboard(index),
    'aria-selected': selection.has(files[index]!.id), 'aria-keyshortcuts': 'ArrowDown ArrowUp Home End Enter Space',
  });

  const allSelected = files.length > 0 && files.every((f) => selection.has(f.id));

  // Cold load: nothing cached to show yet. (Navigating between cached folders keeps
  // the previous list visible until the new one resolves, so no skeleton there.)
  if (loading && files.length === 0) return <FileTableSkeleton view={view} />;
  if (files.length === 0) return <>{empty}</>;

  if (view === "grid") {
    return (
      <div {...focusScope} role="listbox" aria-label="Files" aria-multiselectable="true" className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
        {files.map((f, i) => (
          <div
            key={f.id}
            role="option"
            {...rowFocus(i)}
            {...dragHandlers(f)}
            {...dropHandlers(f)}
            onClick={(e) => handleRowClick(e, files.indexOf(f), f.id)}
            onDoubleClick={() => onOpen(f)}
            className={cn(
              "focus-visible:outline-2 focus-visible:outline-primary group flex cursor-default flex-col gap-2.5 rounded-lg border p-3.5 transition-colors",
              dragOverId === f.id
                ? "border-primary bg-primary/10 ring-2 ring-primary"
                : selection.has(f.id)
                  ? "border-primary/40 bg-primary/[0.06]"
                  : "hover:bg-muted/50",
            )}
          >
            <div className="flex items-start justify-between">
              <FileIcon kind={f.kind} size={38} />
              <div className="flex items-center gap-1">
                <Checkbox
                  aria-label={`Select ${f.name}`}
                  checked={selection.has(f.id)}
                  onClick={(e) => e.stopPropagation()}
                  onCheckedChange={() => {
                    const next = new Set(selection);
                    if (next.has(f.id)) next.delete(f.id);
                    else next.add(f.id);
                    onSelectionChange(next);
                  }}
                />
                <RowActions file={f} onAction={onAction} readOnly={readOnly} trashed={trashed} mirrored={mirrored} />
              </div>
            </div>
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="truncate text-[13.5px] font-medium" title={nameHint(f, names) || undefined}><ShownName file={f} names={names} searchQuery={searchQuery} /></div>
              {f.saving ? <SavingMark /> : null}
            </div>
            {f.description ? <p className="line-clamp-2 [overflow-wrap:anywhere] text-xs text-muted-foreground">{searchQuery && f.snippet ? <SearchHighlight text={f.snippet} query={searchQuery} mode="substring" /> : f.description}</p> : null}
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11.5px] text-muted-foreground">{f.modified}</span>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <FileList
      files={files}
      searchQuery={searchQuery}
      selection={selection}
      onSelectionChange={onSelectionChange}
      onOpen={onOpen}
      sort={sort}
      onSort={onSort}
      onAction={onAction}
      onMove={onMove}
      pluginMenuItems={pluginMenuItems}
      previewOpen={previewOpen}
      readOnly={readOnly}
      trashed={trashed}
      mirrored={mirrored}
      tree={tree}
    />
  );
}
