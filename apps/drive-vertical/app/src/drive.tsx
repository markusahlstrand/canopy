import { SpaceSettingsDialog } from './space-settings-dialog';
import { FlowsDialog } from './flows-dialog';
import { BulkRestore } from './bulk-restore';
import { BulkTrash } from './bulk-trash';
import { SearchMatchFilter, filterMatches, type MatchFilter } from './search-match-filter';
/**
 * The drive screen — the first of the portal's surfaces to run against the vertical
 * (S12, #64).
 *
 * Ported rather than reinvented: the layout, the row shape, the icon-by-kind and the
 * per-row action menu are the portal's, rebuilt on `@canopy/ui` because the portal's
 * own copies of those primitives live behind its `@/components/ui` alias. What is
 * deliberately NOT here is what the vertical cannot do yet — Move waits on the grant
 * decision (#75), and preview/viewers wait on the plugin seam (#73), so neither appears
 * as a menu item that does nothing.
 *
 * Folders and files are one list, folders first, because that is what a drive looks
 * like — but they are two reads and two entity types underneath, and the actions differ.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Button, Icon, Input, Sheet, SheetContent, SheetTitle } from '@canopy/ui';
import { readViewPreferences, saveViewPreferences, watchViewPreferences } from './view-preferences';
import { latestOnly } from './reads';
import { confirmDiscardDrafts, hasUnsavedDrafts } from './drafts';
import { confirmNavigation } from './navigation-guards';
import { indexedMirror, rememberOfflineIdentity, syncMirror } from './scope-mirror';
import { listOfflinePins, offlineSpace, rememberOfflineSpace, removeOfflinePin, setOfflinePin, type FolderPin } from './offline-content';
import { refreshOfflinePins, syncOfflineFolderOnce, type FolderSyncProgress } from './offline-folder-sync';
import { OfflinePreview } from './offline-preview';
import { watchDriveChanges } from './live-updates';
import { PreviewPanel, type PreviewMode } from './preview';
import { PreviewResizeHandle, PREVIEW_WIDTH_VAR, usePreviewWidth } from './preview-resize';
import { AllFilesTable } from './all-files-table';
import { SpaceViewBrowser } from './space-view-browser';
import { ViewPicker } from './view-picker';
import { activeView, filesUnder, pathLabels, readViewChoice, saveViewChoice, type SpaceViews } from './space-views';
import { FileTable, type SortKey, type SortState } from './file-table';
import { AiLabelContext, EntityExtractionContext, FIND_ENTITIES, LABEL_WITH_AI, RELABEL_WITH_AI } from './ai-label';
import { SuggestionsDialog } from './graph-review';
import { builtinApp, PROJECTS_APP, STORE_APP, TASKS_APP } from './builtin-apps';
import { TasksView } from './tasks-view';
import { CalendarView } from './calendar-view';
import { ProjectsView } from './projects-view';
import { StoreView } from './store-view';
import type { FolderPage, FolderTree } from './file-list';
import { Topbar } from './topbar';
import { AccountMenu } from './account-menu';
import { SelectionSummary } from './selection-summary';
import { folderPath, linkedFolderId, linkedView, showInUrl, storedIndex, type DriveEntry } from './folder-links';
import { linkedFileId } from './file-links';
import { CopyFolderLink } from './copy-folder-link';
import { Sidebar, useSites, type NavId } from './sidebar';
import { CreateSpaceDialog } from './create-space-dialog';
import { connectorOf } from './source-abilities';
import { sourceLabel, SourceSignInBanner, sourceSyncNote } from './source-settings';
import { FolderFreshness, useFolderFreshness } from './folder-freshness';
import { followSpace, forgetSourceLink, linkedToSource, openSpace, openSpaceFolder, spaceLabel } from './space-navigation';
import { SpacesDialog } from './spaces-dialog';
import { PluginManagement } from './plugin-management';
import { AppPasswordsDialog } from './app-passwords-dialog';
import { SandboxPlugin } from './sandbox-plugin';
import { effectivePlugins, pluginCreators, pluginManifest, refreshPlugins, useInstalledPlugins, type PluginCreator } from './installed-plugins';
import { PeopleDialog } from './people-dialog';
import { CurrentFolderShare } from './current-folder-share';
import { ShareDialog } from './share-dialog';
import { MoveDialog } from './move-dialog';
import { CategoryUploadDialog } from './category-upload-dialog';
import { NameDialog } from './name-dialog';
import { FileDropZone } from './file-drop-zone';
import { useUploadQueue } from './upload-queue';
import { CommandPalette } from './command-palette';
import { ProcessingButton, ProcessingPanel, useProcessing } from './processing';
import type { Me } from './api';
import { kindOf, type FileItem } from './items';
import { isPlaceholder, usePatches, useSettled } from './pending-writes';
import { driveWrites, landed, nameRefusal, patchFolders, patchRows, savingIds, type DrivePatch, type Listing } from './drive-writes';
import { SaveFailures } from './save-status';
import { fileNameFor } from '@canopy/scope-drive/spec/model';
import { betterName, betterNameSource, NameModeContext, originalName, shownName, type NameMode, type NamedFile } from './names';
import {
  ApiError,
  ROOT_FOLDER_ID,
  currentSite,
  offlineSiteKey,
  SEARCH_MIN,
  contentUrl,
  peopleAccess,
  createFile,
  getSource,
  getSourceStatus,
  type ConnectedSource,
  folderByPath,
  getFolder,
  getFile,
  listFolderPage,
  listSubtreeFilesPage,
  type SubtreeFile,
  listFoldersPage,
  appendRows,
  listSharedFolders,
  listTrashPage,
  search,
  labelWithAi,
  extractEntities,
  getSpaceSettings,
  getSpaceViews,
  type DriveFile,
  type LabelResult,
  type DriveFolder,
  type ListingPage,
  type SharedFolder,
  type SearchHit,
} from './api';
import { forgetSpace, onSpaceRemoved } from './forget-space';

/**
 * Every icon this screen asks for, named once.
 *
 * `Icon` renders a puzzle piece for a name it does not know — a silent fallback, which
 * is the right behaviour for a plugin-supplied name and a trap for ours. Listing them
 * here lets a test assert they all resolve, so a typo is a failure rather than a
 * puzzle piece somebody eventually notices.
 */
export const DRIVE_ICONS = [
  'folder',
  'sparkles',
  'file-text',
  'chevron-right',
  'trash',
  'plus',
  'upload',
  'more',
  'search',
  'grid',
  'list',
  // The topbar's, which this screen renders and so is answerable for.
  'refresh',
  'log-out',
  'panel-left',
  'chevron-left',
  'alert-triangle',
] as const;
export type IconName = (typeof DRIVE_ICONS)[number];

/**
 * The order the table displays, applied to the rows before they become items.
 *
 * The table reports a sort and renders what it is given — it does not sort itself, which
 * is a fact about the component that only a test surfaces. Folders always lead, because a
 * drive that interleaves them is a drive nobody can scan.
 */
/** In the order the table shows: by the name on screen (`names.ts`), or by when. */
function sorted<T extends NamedFile & { updated_at?: string }>(rows: T[], sort: SortState, names: NameMode = 'better'): T[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) =>
    sort.key === 'modified'
      ? dir * (a.updated_at ?? '').localeCompare(b.updated_at ?? '')
      : dir * shownName(a, names).localeCompare(shownName(b, names)),
  );
}

const OFFLINE_WRITE = 'You are offline. Reconnect to save this change.';
/** The least time between re-reads of the screen while pushed changes keep arriving. */
const LIVE_REFRESH_GAP_MS = 3_000;

/** Pages a saved view reads at most: 20 × 500 files. Past that, its groups say they cover the first ones. */
const LENS_PAGES = 20;

/**
 * Re-read the pages already visible, so a live refresh cannot collapse navigation.
 * Only the first page decides whether the view is available: a later page that fails
 * stops the walk and keeps what loaded, with "Load more" resuming from there.
 * `reach` are rows that must stay on screen: pages are read on until they are listed.
 */
async function readLoadedPages<T extends { id: string }>(
  read: (next?: string | null) => Promise<ListingPage<T>>, count: number, current: () => boolean, reach: readonly string[] = [],
): Promise<ListingPage<T> & { pages: number }> {
  let page = await read();
  let entries = page.entries;
  let pages = 1;
  const short = () => reach.some(id => !entries.some(row => row.id === id));
  while ((pages < count || short()) && page.next && current()) {
    try { page = await read(page.next); } catch { break; }
    entries = appendRows(entries, page.entries);
    pages++;
  }
  return { entries, next: page.next, pages };
}

/** Bytes, as the table's `size` column wants them: already formatted, or an em dash. */
function sizeLabel(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['kB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

// Folder ids belong to a space. Two direct grants can carry the same local id.
const folderItemId = (folder: DriveFolder | SharedFolder): string =>
  'siteSlug' in folder ? `shared:${JSON.stringify([folder.siteSlug, folder.id])}` : folder.id;

const folderItem = (folder: DriveFolder | SharedFolder): FileItem => ({
  id: folderItemId(folder),
  name: folder.name,
  kind: 'folder',
  modified: '—',
  size: '—',
  isFolder: true,
  path: folder.path,
  description: 'siteName' in folder ? `${folder.siteName} / ${folder.path}` : undefined,
});

/** What a file without content says in the listing; see `emptyContentLabel`. */
const NO_CONTENT = 'No content yet';
/**
 * In an S3 space a file without content is one whose bytes stay in the bucket (outside the backup
 * folders), or one whose copy is still on its way; either way, the bucket holds it.
 */
/** The preview's word for an S3 file Canopy holds no copy of. */
export const S3_ONLY_MESSAGE = 'This file stays on your S3 storage: Canopy copies only the files in the space’s backup folders. Opening it straight from the bucket is coming; until then, open it on the NAS, or add its folder to the backups in space settings.';
export const emptyContentLabel = (provider: string | undefined) => provider === 'canopy.s3' ? 'On S3 only' : NO_CONTENT;

const fileItem = (file: DriveFile, mime?: string | null, empty = NO_CONTENT): FileItem => ({
  id: file.id,
  name: file.name,
  betterName: betterName(file),
  originalName: originalName(file),
  betterNameSource: betterNameSource(file),
  downloadName: fileNameFor(file),
  // The listing has no MIME; use the filename until an opened version supplies one.
  kind: kindOf(mime, file.name),
  modified: file.current_version_id ? when(file.updated_at) : empty,
  size: '—',
  isFolder: false,
});

/** A breadcrumb: the trail back to the root, built from the folder's own path. */
interface Crumb {
  id: string;
  name: string;
}

/**
 * A row read inside a folder opened in place, with the folders between the one on screen
 * and it: opening a nested folder walks the breadcrumbs through them.
 */
interface NestedRow {
  item: FileItem;
  folder?: DriveFolder;
  file?: DriveFile;
  via: Crumb[];
}

export interface DriveScreenProps {
  onError: (message: string | null) => void;
  /** The shell's account menu lives in the topbar, which this screen renders. */
  auth: Me;
  onSignIn: () => void;
  onSignOut: () => void;
}

/** Two entries with the same key show the same screen, so moving between them is no move. */
const entryKey = ({ folderId, view, fileId }: Pick<DriveEntry, 'folderId' | 'view' | 'fileId'>) => JSON.stringify([folderId, view, fileId]);

export function DriveScreen({ onError, auth, onSignIn, onSignOut }: DriveScreenProps) {
  const initialFileId = useRef(linkedFileId()).current;
  const initialPath = useRef(folderPath()).current;
  const initialFolderId = useRef(linkedFolderId()).current;
  const [linkPending, setLinkPending] = useState(!!initialFileId || !!initialFolderId || !!initialPath);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const skipLinkedListing = useRef(false);
  const linkNavigation = useRef(0);
  /** What the current history entry shows, and its address, for a Back that gets refused. */
  const shownEntry = useRef<DriveEntry | null>(null);
  const shownUrl = useRef<string | null>(null);
  /** The navigation whose link failed for a reason a reload can fix, so it stays in the URL. */
  const retryableLink = useRef<number | null>(null);
  /** What the screen showed while the failed link held the URL; anything else is the person moving on. */
  const retryableShown = useRef<string | null>(null);
  const [folderRecovery, setFolderRecovery] = useState(0);
  const unavailableFolder = useRef<string | null>(null);
  const [linkListingUnavailable, setLinkListingUnavailable] = useState(false);
  const [folderId, setFolderId] = useState(ROOT_FOLDER_ID);
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  const [trashNext, setTrashNext] = useState<string | null>(null);
  const [filesNext, setFilesNext] = useState<string | null>(null);
  const [foldersNext, setFoldersNext] = useState<string | null>(null);
  const [loadingPage, setLoadingPage] = useState(false);
  /** How far the listing on screen has been paged, and new folders its next read must get as far as. */
  const listingDepth = useRef<{ folder: string; files: number; folders: number; reach?: string[] }>({ folder: ROOT_FOLDER_ID, files: 1, folders: 1 });
  // What the server last said. Everything drawn is this with the unsaved changes over it.
  const [listedFolders, setFolders] = useState<(DriveFolder | SharedFolder)[]>([]);
  const [listedRows, setFiles] = useState<DriveFile[]>([]);
  const patches = usePatches<DrivePatch>('drive');
  const patchesRef = useRef(patches);
  patchesRef.current = patches;
  const [busy, setBusy] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [view, setView] = useState<'drive' | 'trash' | 'search' | 'shared'>(linkedView);
  const searchOrigin = useRef<'drive' | 'trash' | 'shared'>('drive');
  const [term, setTerm] = useState('');
  const [foundHits, setHits] = useState<SearchHit[]>([]);
  const [matchFilter, setMatchFilter] = useState<MatchFilter>('all');
  const [binned, setTrash] = useState<DriveFile[]>([]);
  const hits = useMemo(() => patchRows(foundHits, patches, { kind: 'space' }), [foundHits, patches]);
  const visibleHits = filterMatches(hits, matchFilter);
  const trash = useMemo(() => patchRows(binned, patches, { kind: 'trash' }), [binned, patches]);
  // Shared folders belong to other spaces, which no change made here touches.
  const folders = useMemo(() => view === 'drive' ? patchFolders(listedFolders as DriveFolder[], patches, folderId) : listedFolders,
    [listedFolders, patches, view, folderId]);
  const files = useMemo(() => view === 'drive' ? patchRows(listedRows, patches, { kind: 'folder', folderId }) : listedRows,
    [listedRows, patches, view, folderId]);
  const saving = useMemo(() => savingIds(patches), [patches]);
  /** A row whose change is still on its way says so. */
  const mark = (item: FileItem): FileItem => (saving.has(item.id) ? { ...item, saving: true } : item);
  const [renaming, setRenaming] = useState<{ kind: 'file' | 'folder'; id: string; name: string } | null>(null);
  const [moving, setMoving] = useState<FileItem[] | null>(null);
  /** Files waiting for their a3doc categories before they queue. */
  const [filing, setFiling] = useState<{ folderId: string; path: string; destination: string; files: File[] } | null>(null);
  const [creating, setCreating] = useState(false);
  const [creatingFile, setCreatingFile] = useState<PluginCreator | null>(null);
  const [previewing, changePreview] = useState<string | null>(null);
  // Docked beside the list, or covering the screen; remembered across files and sessions.
  const [previewMode, changePreviewMode] = useState<PreviewMode>(() => {
    try { return localStorage.getItem('canopy.previewMode') === 'full' ? 'full' : 'split'; } catch { return 'split'; }
  });
  const setPreviewMode = useCallback((mode: PreviewMode) => {
    changePreviewMode(mode);
    try { localStorage.setItem('canopy.previewMode', mode); } catch { /* storage unavailable: keep it for this session */ }
  }, []);
  const [previewWidth, setPreviewWidth] = usePreviewWidth();
  const previewId = useRef(previewing);
  previewId.current = previewing;
  const previewSaving = useRef(false);
  const onPreviewSaving = useCallback((saving: boolean) => { previewSaving.current = saving; }, []);
  const setPreviewing = useCallback((id: string | null) => {
    // A text save in flight must land before the preview can move, or it would PUT behind a discard prompt.
    if (id !== previewId.current && previewSaving.current) return false;
    if (id !== previewId.current && !confirmDiscardDrafts()) return false;
    changePreview(id);
    return true;
  }, []);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [spaceSettingsOpen, setSpaceSettingsOpen] = useState(false);
  /** Settings were opened to sign in to the source, so they start there. */
  const [settingsSignIn, setSettingsSignIn] = useState(false);
  const [flowsOpen, setFlowsOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [spacesOpen, setSpacesOpen] = useState(false);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [viewersOpen, setViewersOpen] = useState(false);
  const [appPasswordsOpen, setAppPasswordsOpen] = useState(false);
  const [activePluginId, setActivePluginId] = useState<string | null>(null);
  // The app open now, for a read that answers after the reader may have left it.
  const openApp = useRef(activePluginId);
  openApp.current = activePluginId;
  const exitPluginApp = useCallback(() => {
    if (activePluginId && !confirmDiscardDrafts()) return false;
    setActivePluginId(null);
    return true;
  }, [activePluginId]);
  const installedPlugins = useInstalledPlugins();
  const pluginApps = effectivePlugins(installedPlugins).filter(row => row.enabled === 1 && !!pluginManifest(row).contributes.detailView);
  const activePlugin = pluginApps.find(row => row.id === activePluginId);
  const activeBuiltin = builtinApp(activePluginId);
  const creators = pluginCreators(installedPlugins).map(({ row, creator }) => ({ key: `${row.id}:${creator.id}`, label: creator.label, icon: creator.icon, creator }));
  const startCreate = (key: string) => {
    const chosen = creators.find(entry => entry.key === key)?.creator;
    if (chosen) startWrite(() => setCreatingFile(chosen));
  };
  /** The folder whose sharing is open. Null is closed — one dialog, one folder at a time. */
  const [sharing, setSharing] = useState<{ id: string; name: string } | null>(null);
  /**
   * Whether this login administers the people here — asked once, on mount.
   *
   * A boolean from the server rather than a role name read off the session: the answer is
   * a permission decision, and the operation that makes it is the same one the invite
   * routes gate on, so the menu cannot offer what the routes would refuse.
   */
  const [canManagePeople, setCanManagePeople] = useState(false);
  const siteList = useSites();
  const liveSpace = siteList.sites?.find(site => site.current)?.slug ?? null;
  const shownSpace = useRef(liveSpace);
  shownSpace.current = liveSpace;
  const relistSpaces = useRef(siteList.retry);
  relistSpaces.current = siteList.retry;
  // Another tab deleted a space. The one on screen is left for the home space; any other leaves the list.
  useEffect(() => {
    // Set when this screen is gone: an answer that comes after it must not act for a screen that is no longer there.
    let left = false;
    const stop = onSpaceRemoved((slug, principal) => {
    const here = slug === (shownSpace.current ?? currentSite());
    void forgetSpace(slug, principal).then(() => {
      if (left) return;
      if (!here) return relistSpaces.current();
      const url = new URL(window.location.href);
      for (const key of ['site', 'path', 'folder', 'file', 'view']) url.searchParams.delete(key);
      url.hash = '';
      window.location.replace(url);
    });
    });
    return () => {
      left = true;
      stop();
    };
  }, []);
  // A space mirroring an a3doc folder follows a3doc's tree (#358): no new folders, renames, moves
  // or deletes, and uploads only when its a3doc user may make them. The operations refuse the
  // rest; this hides what would only be refused.
  const [source, setSource] = useState<ConnectedSource | null>(null);
  const [sourceTick, setSourceTick] = useState(0);
  const sourceReads = useRef(latestOnly());
  const refreshSource = useCallback(async () => {
    const ticket = sourceReads.current.take();
    const site = currentSite();
    try {
      const next = await getSource();
      if (sourceReads.current.current(ticket) && currentSite() === site) setSource(next ?? null);
    } catch { /* An unavailable source status leaves the last answer in place. */ }
  }, []);
  useEffect(() => {
    setSource(null);
    void refreshSource();
    return () => sourceReads.current.invalidate();
  }, [liveSpace, sourceTick, refreshSource]);
  const mirrored = source !== null, canUpload = !source || source.canUpload;
  const emptyLabel = emptyContentLabel(source?.provider);
  const itemOf = (file: DriveFile, mime?: string | null) => fileItem(file, mime, emptyLabel);
  // Whether this space runs Document AI: the menus offer "Label with AI" only where it does.
  const [aiLabel, setAiLabel] = useState(false);
  // And whether it reads people and companies from documents: the Details tab offers "Find people and companies" only then.
  const [aiExtract, setAiExtract] = useState(false);
  useEffect(() => {
    let current = true;
    setAiLabel(false);
    setAiExtract(false);
    // Read again when the screen reconnects: a read that failed offline must not hide the items for good.
    if (!offline) getSpaceSettings().then(settings => { if (current) { setAiLabel(settings.autoLabel === true); setAiExtract(settings.extractEntities === true); } }).catch(() => {});
    return () => { current = false; };
  }, [liveSpace, sourceTick, offline]);
  /**
   * The space's saved metadata views, and the person's own pick among them (this device). Read
   * with the settings: a view an owner just saved is on offer once the dialog closes.
   */
  const [spaceViews, setSpaceViews] = useState<SpaceViews | null>(null);
  const [viewChoice, setViewChoice] = useState<string | null>(() => readViewChoice(currentSite()));
  useEffect(() => {
    let current = true;
    setViewChoice(readViewChoice(liveSpace ?? currentSite()));
    if (!offline) getSpaceViews().then(next => { if (current) setSpaceViews(Array.isArray(next?.views) && Array.isArray(next.categories) ? next : null); }).catch(() => { if (current) setSpaceViews(null); });
    return () => { current = false; };
  }, [liveSpace, sourceTick, offline]);
  /** Where in the open view the person is: the chosen value at each level. */
  const [lensPath, setLensPath] = useState<string[]>([]);
  const [lensListed, setLensFiles] = useState<SubtreeFile[]>([]);
  const lensFiles = useMemo(() => patchRows(lensListed, patches, { kind: 'space' }), [lensListed, patches]);
  const [lensMore, setLensMore] = useState(false);
  /** What the last "Label with AI" queued, shown above the list until the next one — and how to go on when a folder had more. */
  const [labelNotice, setLabelNotice] = useState<{ text: string; more?: () => void } | null>(null);
  /** The processing panel: what the space is working on in the background. `nudge` re-reads it after a request queues work. */
  const [processingOpen, setProcessingOpen] = useState(false);
  const [processingNudge, setProcessingNudge] = useState(0);
  const processing = useProcessing({ enabled: !!auth.user && !offline, space: liveSpace, nudge: processingNudge, open: processingOpen });
  const labelItem = (item: FileItem, relabel: boolean, after?: string) => void act(async () => {
    const result = await labelWithAi(item.isFolder ? { folderId: item.id, relabel, ...(after ? { after } : {}) } : { fileId: item.id });
    const next = result.next;
    setLabelNotice({ text: labelNoticeFor(item, result), ...(next ? { more: () => labelItem(item, relabel, next) } : {}) });
    setProcessingNudge(n => n + 1);
  });
  /**
   * "Find people and companies": on a file, read it again now; on a folder, queue its files for
   * reading — a version already read is skipped by the runs.
   */
  const findEntitiesIn = (item: FileItem, after?: string) => void act(async () => {
    const result = await extractEntities(item.isFolder ? { folderId: item.id, ...(after ? { after } : {}) } : { fileId: item.id });
    const next = result.next;
    setLabelNotice({ text: extractNoticeFor(item, result), ...(next ? { more: () => findEntitiesIn(item, next) } : {}) });
    setProcessingNudge(n => n + 1);
  });
  // An empty mirrored folder is a question, so it answers with what the last sync found.
  const [syncNote, setSyncNote] = useState<ReturnType<typeof sourceSyncNote>>(null);
  // The note only shows over an empty mirrored folder, so it is read only then, and again after
  // each pushed change while the folder stays empty: the first sync's outcome replaces "under way".
  const [changeCount, setChangeCount] = useState(0);
  const showsSyncNote = mirrored && view === 'drive' && !busy && folders.length === 0 && files.length === 0;
  useEffect(() => {
    let current = true;
    if (!showsSyncNote) { setSyncNote(null); return; }
    getSourceStatus().then(next => { if (current) setSyncNote(sourceSyncNote(next)); }).catch(() => {});
    return () => { current = false; };
  }, [source, showsSyncNote, changeCount]);
  const [savedSpace, setSavedSpace] = useState<string | null>(null);
  const cacheSpace = liveSpace ?? savedSpace ?? currentSite();
  const [offlinePins, setOfflinePins] = useState<FolderPin[]>([]);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinProgress, setPinProgress] = useState<FolderSyncProgress | null>(null);
  /** Offline-copy failures per pinned folder, so one folder's outcome cannot clear another's. */
  const [pinErrors, setPinErrors] = useState<Record<string, string>>({});
  const setPinError = useCallback((pin: Pick<FolderPin, 'principal' | 'space' | 'folderId'>, error: unknown) => {
    const key = `${pin.principal}\n${pin.space}\n${pin.folderId}`;
    setPinErrors(current => {
      if (error == null) { if (!(key in current)) return current; const rest = { ...current }; delete rest[key]; return rest; }
      return { ...current, [key]: error instanceof Error ? error.message : String(error) };
    });
  }, []);
  useEffect(() => {
    if (!auth.principal) return;
    let active = true;
    if (liveSpace) {
      setSavedSpace(liveSpace);
      void rememberOfflineSpace(auth.principal, currentSite() ?? '', liveSpace).catch(() => {});
      // The URL names this space even with no selection, so an offline reload looks it up by slug.
      if (currentSite() !== liveSpace) {
        void rememberOfflineSpace(auth.principal, liveSpace, liveSpace).catch(() => {});
        void rememberOfflineIdentity(offlineSiteKey(liveSpace), auth.principal).catch(() => {});
      }
    } else {
      void offlineSpace(auth.principal, currentSite() ?? '').then(space => { if (active) setSavedSpace(space); }).catch(() => {});
    }
    return () => { active = false; };
  }, [auth.principal, liveSpace]);
  const reloadPins = useCallback(async () => {
    if (!auth.principal || !cacheSpace) { setOfflinePins([]); return; }
    try { setOfflinePins(await listOfflinePins(auth.principal, cacheSpace)); }
    catch { setOfflinePins([]); }
  }, [auth.principal, cacheSpace]);
  const reportPinUpdate = useCallback(async (error?: unknown, pin?: FolderPin) => {
    if (error !== undefined && pin) setPinError(pin, error);
    await reloadPins();
  }, [reloadPins, setPinError]);
  useEffect(() => { void reloadPins(); }, [reloadPins, folderId, offline]);
  // A delayed background refresh re-reads these when it fires, not when it was requested.
  const pinRefreshScope = useRef<string | null>(null);
  pinRefreshScope.current = auth.principal && cacheSpace && !offline && !busy && view === 'drive' ? `${auth.principal}\n${cacheSpace}` : null;
  useEffect(() => () => { pinRefreshScope.current = null; }, []);
  useEffect(() => {
    if (!auth.principal || !cacheSpace || offline || busy || view !== 'drive') return;
    const scope = `${auth.principal}\n${cacheSpace}`;
    void refreshOfflinePins(auth.principal, cacheSpace, undefined, reportPinUpdate,
      () => pinRefreshScope.current === scope && navigator.onLine !== false).then(reloadPins).catch(() => {});
  }, [auth.principal, cacheSpace, offline, busy, view, listedRows, reloadPins, reportPinUpdate]);
  useEffect(() => { void refreshPlugins().catch(() => {}); }, []);

  useEffect(() => {
    if (!initialFileId && !initialFolderId && !initialPath) return;
    let active = true;
    const generation = linkNavigation.current;
    // A file link opens the permission-checked preview without requiring ancestor access.
    const resolve = async () => {
      if (initialFileId) {
        const { file } = await getFile(initialFileId);
        if (!active || generation !== linkNavigation.current) return;
        changePreview(file.id);
        try {
          const folder = await getFolder(file.folder_id);
          if (!active || generation !== linkNavigation.current) return;
          setFolderId(folder.id);
          setCrumbs(folder.id === ROOT_FOLDER_ID ? [] : [{ id: folder.id, name: folder.path }]);
        } catch {
          if (active && generation === linkNavigation.current) { unavailableFolder.current = file.folder_id; skipLinkedListing.current = true; setLinkListingUnavailable(true); setLinkMessage('The file is open, but its folder could not be loaded.'); }
        }
      } else {
        const folder = await (initialFolderId ? getFolder(initialFolderId) : folderByPath(initialPath));
        if (!active || generation !== linkNavigation.current) return;
        if (folder) { setFolderId(folder.id); setCrumbs(folder.id === ROOT_FOLDER_ID ? [] : [{ id: folder.id, name: folder.path }]); }
        else setLinkMessage('This folder is unavailable or you do not have access.');
      }
    };
    void resolve().catch((error: unknown) => {
      const subject = initialFileId ? 'file' : 'folder';
      if (!active || generation !== linkNavigation.current) return;
      const unavailable = error instanceof ApiError && [401, 403, 404].includes(error.status);
      if (!unavailable) retryableLink.current = generation;
      setLinkMessage(unavailable
        ? `This ${subject} is unavailable or you do not have access.`
        : `Could not open the ${subject} link. Reload to retry.`);
    }).finally(() => { if (active) setLinkPending(false); });
    return () => { active = false; };
  }, [initialFileId, initialFolderId, initialPath]);

  useEffect(() => { setLinkMessage(null); }, [folderId, view]);

  // A pending link is still the URL's to answer: writing now would replace it with the root.
  useEffect(() => {
    if (linkPending) return;
    const entry = { folderId, crumbs, view, fileId: previewing, term: view === 'search' ? term : '' };
    // A link a reload can still open keeps the URL until the screen changes — opening a preview
    // moves on without a navigation — and then the failed link stays one Back away.
    let leftFailedLink = false;
    if (retryableLink.current === linkNavigation.current) {
      retryableShown.current ??= entryKey(entry);
      if (retryableShown.current === entryKey(entry)) return;
      retryableLink.current = null;
      leftFailedLink = true;
    }
    retryableShown.current = null;
    const previous = shownEntry.current;
    const moved = leftFailedLink || (previous !== null && entryKey(previous) !== entryKey(entry));
    shownEntry.current = showInUrl(cacheSpace, entry, moved);
    shownUrl.current = window.location.href;
  }, [linkPending, cacheSpace, folderId, crumbs, previewing, view]);

  // Typing writes no entry, but the Search entry on screen keeps the latest term, so Back
  // and then Forward return to it. Declared after the URL effect: a new search pushes first.
  useEffect(() => {
    const shown = shownEntry.current;
    if (view !== 'search' || shown?.view !== 'search' || shown.term === term) return;
    shownEntry.current = { ...shown, term };
    window.history.replaceState(shownEntry.current, '');
  }, [term, view]);

  useEffect(() => {
    if (!mobileNavOpen || !window.matchMedia) return;
    const desktop = window.matchMedia('(min-width: 768px)');
    const closeOnDesktop = () => { if (desktop.matches) setMobileNavOpen(false); };
    desktop.addEventListener('change', closeOnDesktop);
    closeOnDesktop();
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, [mobileNavOpen]);
  /** The topbar's Upload button and the palette's action both reach the one file input. */
  const uploadRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [bulkTrigger, setBulkTrigger] = useState<HTMLElement | null>(null);
  /** Items this screen just trashed, restored or moved away are gone from it; so is their selection. */
  const unselect = (ids: string[]) => setSelection(previous => new Set([...previous].filter(id => !ids.includes(id))));
  const [savedView] = useState(readViewPreferences);
  const [layout, setLayout] = useState<'list' | 'grid'>(savedView.layout);
  const [hideEmptyFolders, setHideEmptyFolders] = useState(savedView.hideEmptyFolders === true);
  const [names, setNames] = useState<NameMode>(savedView.names ?? 'better');
  /** The flat view: every file at or below this folder, its folders and labels as tags. */
  const [allFiles, setAllFiles] = useState(false);
  const [subtreeListed, setSubtreeFiles] = useState<SubtreeFile[]>([]);
  const subtreeFiles = useMemo(() => patchRows(subtreeListed, patches, { kind: 'space' }), [subtreeListed, patches]);
  const [subtreeNext, setSubtreeNext] = useState<string | null>(null);
  const [sort, setSort] = useState<SortState>(savedView.sort);
  // Only files already loaded in the active listing participate. Match its sort
  // order, and use the same draft boundary as table and palette navigation.
  /**
   * The saved view on screen, or null for the folders. A view is the space's front page: it
   * shows at the top of the space, and opening any folder (a link, the sidebar) shows that
   * folder as it really is. Offline there is no view; the mirror holds folders.
   */
  const lens = view === 'drive' && folderId === ROOT_FOLDER_ID && !offline && !linkPending && !linkListingUnavailable
    ? activeView(viewChoice, spaceViews) : null;
  const lensId = lens?.id ?? null;
  const lensNames = useMemo(() => new Map((spaceViews?.categories ?? []).map(c => [c.id, c.name])), [spaceViews]);
  const lensLeaf = lens && lensPath.length >= lens.groupBy.length ? filesUnder(lensFiles, lens.groupBy, lensPath, lensNames) : [];
  // A string, not the array: a reload that recreates the same grouping keeps the drill-down.
  const lensGrouping = lens?.groupBy.join(',') ?? null;
  useEffect(() => { setLensPath([]); }, [lensId, lensGrouping, liveSpace]);
  const showingAll = allFiles && view === 'drive' && !offline && !lens;
  // A mirrored folder is checked against its source when it is opened (and on demand): the
  // listing shows what is indexed at once, and a check that lands changes re-reads it quietly.
  const freshness = useFolderFreshness(folderId, mirrored && !source?.signIn && view === 'drive' && !allFiles && !offline && !lens, () => void refreshRef.current(false, true));
  const driveRows: DriveFile[] = lens ? lensLeaf : showingAll ? subtreeFiles : files;
  const previewFiles = offline ? [] : view === 'drive' ? sorted(driveRows, sort, names) : view === 'search' ? sorted(visibleHits, sort, names) : [];
  const previewIndex = previewFiles.findIndex(file => file.id === previewing);
  // The server's rows, not the patched ones: the panel re-reads the file when its row changes, and a
  // read made before a rename was saved would answer the old name and never be asked again.
  const serverRows: DriveFile[] = view === 'search' ? foundHits : lens ? lensListed : showingAll ? subtreeListed : listedRows;
  const listedPreview = previewing ? serverRows.find(file => file.id === previewing) : undefined;
  const previewNavigation = previewIndex < 0 ? undefined : {
    previous: previewFiles[previewIndex - 1]?.id ?? null,
    next: previewFiles[previewIndex + 1]?.id ?? null,
    moreAvailable: view === 'drive' && !lens && (showingAll ? subtreeNext : filesNext) !== null,
    onOpen: (id: string) => { setPreviewing(id); },
  };
  const reads = useRef(latestOnly());
  /**
   * The CURRENT refresh, not the one an action closed over.
   *
   * An action started in folder A resolves after the user has opened folder B. Calling
   * the refresh it captured would read folder A — and, worse, claim the screen's ticket
   * while doing it, so folder B's own read could no longer correct the result. A ref
   * keeps "refresh what is on screen" true at the moment it is called.
   */
  const refreshRef = useRef<(retryFolder?: boolean, quiet?: boolean) => Promise<void>>(async () => {});
  useEffect(() => watchViewPreferences(value => {
    setLayout(value.layout);
    setSort(value.sort);
    setHideEmptyFolders(value.hideEmptyFolders === true);
    setNames(value.names ?? 'better');
  }), []);
  /** Every save carries every preference, since a save replaces the stored record. */
  const saveView = (change: Partial<{ layout: 'list' | 'grid'; sort: SortState; hideEmptyFolders: boolean; names: NameMode }>) => {
    const { names: nextNames = names, ...rest } = change;
    saveViewPreferences({ layout, sort, ...(hideEmptyFolders ? { hideEmptyFolders } : {}), ...rest, ...(nextNames === 'original' ? { names: 'original' as const } : {}) });
  };
  // Only the online listing knows a folder is empty; a folder without the mark always shows.
  const shownFolders = view === 'drive' && hideEmptyFolders ? folders.filter(folder => folder.empty !== true) : folders;
  const hiddenFolders = folders.length - shownFolders.length;

  // Folders opened in place in the list. Their rows are remembered so that opening,
  // selecting and acting on them works as it does for the folder's own rows.
  const nestedRef = useRef<ReadonlyMap<string, NestedRow>>(new Map());
  const [nested, setNested] = useState<ReadonlyMap<string, NestedRow>>(nestedRef.current);
  // Bumped with every new scope: a read that started under an earlier one must not land.
  const nestedScope = useRef(0);
  useEffect(() => { nestedScope.current++; nestedRef.current = new Map(); setNested(nestedRef.current); }, [folderId, view, hideEmptyFolders]);
  const readNested = useCallback(async (parent: FileItem, levelSort: SortState, next: string | null): Promise<FolderPage> => {
    // A folder still being created has nothing in it yet, and no id the server knows.
    if (isPlaceholder(parent.id)) return { entries: [], next: null };
    const scope = nestedScope.current;
    const via = [...(nestedRef.current.get(parent.id)?.via ?? []), { id: parent.id, name: parent.name }];
    let subfolders: DriveFolder[] = [];
    let contents: ListingPage<DriveFile>;
    try {
      if (next === null) {
        // Every folder page, and a failed one fails the read: a partial list would drop
        // the remaining folders with no error and nothing to resume from.
        const allFolders = async () => {
          let page = await listFoldersPage(parent.id);
          let entries = page.entries;
          while (page.next) {
            page = await listFoldersPage(parent.id, page.next);
            entries = appendRows(entries, page.entries);
          }
          return entries;
        };
        const [inside, page] = await Promise.all([allFolders(), listFolderPage(parent.id)]);
        subfolders = inside;
        contents = page;
      } else {
        contents = await listFolderPage(parent.id, next);
      }
    } catch (e: unknown) {
      // Offline, an opened folder reads from the metadata mirror, as the screen's own does.
      const unreachable = e instanceof TypeError || (e instanceof ApiError && e.status >= 500);
      const saved = next === null && unreachable && auth.principal
        ? await indexedMirror.folder(auth.principal, parent.id).catch(() => null) : null;
      if (!saved) throw e;
      subfolders = saved.folders;
      contents = { entries: saved.files, next: null };
    }
    // Another folder is on screen now: its rows would carry this one's breadcrumbs.
    if (scope !== nestedScope.current) return { entries: [], next: null };
    const inside: Listing = { kind: 'folder', folderId: parent.id };
    const shown = patchRows(hideEmptyFolders ? subfolders.filter(folder => folder.empty !== true) : subfolders, patchesRef.current, inside);
    const savingNow = savingIds(patchesRef.current);
    const marked = (item: FileItem): FileItem => (savingNow.has(item.id) ? { ...item, saving: true } : item);
    const rows: NestedRow[] = [
      ...sorted(shown, levelSort).map(folder => ({ item: marked(folderItem(folder)), folder, via })),
      ...sorted(patchRows(contents.entries, patchesRef.current, inside), levelSort, names).map(file => ({ item: marked(itemOf(file)), file, via })),
    ];
    const known = new Map(nestedRef.current);
    if (next === null) {
      // A fresh read replaces what this folder held: a row moved or trashed elsewhere is gone,
      // and so is everything remembered below a folder that is.
      const kept = new Set(rows.map(row => row.item.id));
      const gone = new Set<string>();
      for (const [id, row] of known) if (row.via.at(-1)?.id === parent.id && !kept.has(id)) gone.add(id);
      for (const [id, row] of known) if (gone.has(id) || row.via.some(crumb => gone.has(crumb.id))) known.delete(id);
    }
    for (const row of rows) known.set(row.item.id, row);
    nestedRef.current = known;
    setNested(known);
    return { entries: rows.map(row => row.item), next: contents.next };
  }, [auth.principal, hideEmptyFolders, names, emptyLabel]);
  const folderTree = useMemo<FolderTree>(() => ({ read: readNested, scope: `${folderId}\n${hideEmptyFolders}` }), [readNested, folderId, hideEmptyFolders]);
  // One array per listing: the table reloads (open folders included) when it changes, so a
  // new one on every render would re-read each open folder whenever one finished loading.
  const listed = useMemo(
    () => [...sorted(shownFolders, sort).map(folder => mark(folderItem(folder))), ...sorted(files, sort, names).map((file) => mark(itemOf(file)))],
    // `patches` too: folders opened in place re-read, and must show a change made inside them.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `shownFolders` is derived from these
    [folders, files, patches, sort, view, hideEmptyFolders, names, emptyLabel],
  );
  const nestedItems = [...nested.values()].map(row => row.item);
  const nestedFiles = [...nested.values()].flatMap(row => (row.file ? [row.file] : []));
  /** A row opened in place lives in its own folder, not the one on screen. */
  const nestedParents = new Map([...nested].flatMap(([id, row]) => {
    const parent = row.folder?.parent_id ?? row.file?.folder_id;
    return parent ? [[id, parent] as const] : [];
  }));
  /** Rows on screen plus rows opened in place, once each: a refresh can list a row in both. */
  const listedFiles = appendRows(files, nestedFiles);
  const uploads = useUploadQueue(() => refreshRef.current());

  const changeMatchFilter = (value: MatchFilter) => { reads.current.invalidate(); setMatchFilter(value); setSelection(new Set()); setBusy(true); };

  /** One refresh for both views, so an action never leaves half the screen stale. */
  /**
   * `quiet` is a refresh nobody asked for (a pushed change): it re-reads what is on screen without
   * the loading state, so a sync landing an item a second neither flickers an empty folder between
   * skeleton and empty state nor spins the topbar.
   */
  const refresh = useCallback(async (retryFolder = false, quiet = false) => {
    if (linkPending) return;
    if (skipLinkedListing.current && view === 'drive') {
      if (!retryFolder || !unavailableFolder.current) { setBusy(false); return; }
      const generation = linkNavigation.current;
      setBusy(true);
      try {
        const folder = await getFolder(unavailableFolder.current);
        if (generation !== linkNavigation.current) return;
        skipLinkedListing.current = false;
        setLinkListingUnavailable(false);
        setLinkMessage(null);
        setFolderRecovery(value => value + 1);
        setFolderId(folder.id);
        setCrumbs(folder.id === ROOT_FOLDER_ID ? [] : [{ id: folder.id, name: folder.path }]);
        // The state update schedules the listing refresh for the recovered folder.
      } catch { /* Keep the preview and the explicit retry action available. */ }
      finally { if (generation === linkNavigation.current) setBusy(false); }
      return;
    }
    if (view !== 'drive' || listingDepth.current.folder !== folderId) {
      listingDepth.current = { folder: view === 'drive' ? folderId : '', files: 1, folders: 1 };
    }
    const ticket = reads.current.take();
    if (!quiet) setBusy(true);
    setLoadingPage(false);
    setFoldersNext(null);
    setFilesNext(null);
    setSubtreeNext(null);
    setTrashNext(null);
    setLoadFailed(false);
    try {
      if (view === 'search') {
        // Below the floor there is nothing to ask for, and asking would be a 400.
        const q = term.trim();
        const found = q.length >= SEARCH_MIN ? (await search(q, 50, matchFilter === 'all' ? undefined : matchFilter)).hits : [];
        // Checked AFTER the await, every time: an answer that arrives for a term the
        // box no longer holds is stale, and writing it is how a search shows results
        // for what you typed a moment ago.
        if (!reads.current.current(ticket)) return;
        setHits(found);
      } else if (view === 'shared') {
        const shared = await listSharedFolders();
        if (!reads.current.current(ticket)) return;
        setFolders(shared.folders);
        setFiles([]);
      } else if (view === 'trash') {
        const bin = await listTrashPage();
        if (!reads.current.current(ticket)) return;
        setTrash(bin.entries);
        setTrashNext(bin.next);
      } else if (lensId) {
        // A view groups the whole space, so it reads every file it can, up to a bound.
        const contents = await readLoadedPages(next => listSubtreeFilesPage(ROOT_FOLDER_ID, next), LENS_PAGES, () => reads.current.current(ticket));
        if (!reads.current.current(ticket)) return;
        setLensFiles(contents.entries);
        setLensMore(contents.next !== null);
      } else if (allFiles) {
        const contents = await readLoadedPages(next => listSubtreeFilesPage(folderId, next), listingDepth.current.files, () => reads.current.current(ticket));
        if (!reads.current.current(ticket)) return;
        setSubtreeFiles(contents.entries);
        setSubtreeNext(contents.next);
      } else {
        const depth = { ...listingDepth.current };
        const [subfolders, contents] = await Promise.all([
          readLoadedPages(next => listFoldersPage(folderId, next), depth.folders, () => reads.current.current(ticket), depth.reach),
          readLoadedPages(next => listFolderPage(folderId, next), depth.files, () => reads.current.current(ticket)),
        ]);
        if (!reads.current.current(ticket)) return;
        // Reached once is enough: from here the depth keeps them listed.
        listingDepth.current = { ...listingDepth.current, folders: Math.max(listingDepth.current.folders, subfolders.pages),
          reach: listingDepth.current.reach?.filter(id => !depth.reach?.includes(id)) };
        setFolders(subfolders.entries);
        setFoldersNext(subfolders.next);
        setFiles(contents.entries);
        setFilesNext(contents.next);
        // The online listing stays the hot path. The spine feed updates the offline
        // metadata mirror in the background; a failed cache write cannot fail a read.
        if (auth.principal) void syncMirror(auth.principal).catch(() => {});
      }
      setOffline(false);
      setLoadFailed(false);
      onError(null);
    } catch (e: unknown) {
      // A stale failure is as misleading as a stale answer: the folder it belonged to
      // is not the one on screen.
      if (!reads.current.current(ticket)) return;
      if (e instanceof ApiError && e.status === 401) {
        // The API client revokes device access for the captured login. Clear the
        // visible listing too, without letting a stale refusal clear a newer cache.
        setFiles([]); setFolders([]); setTrash([]); setHits([]);
        setPreviewing(null); setCmdOpen(false); setOfflinePins([]); setOffline(false);
      }
      if (view === 'drive' && auth.principal &&
          (e instanceof TypeError || (e instanceof ApiError && e.status >= 500))) {
        try {
          const saved = await indexedMirror.folder(auth.principal, folderId);
          if (!reads.current.current(ticket)) return;
          if (saved) {
            setFolders(saved.folders);
            setFiles(saved.files);
            if (!hasUnsavedDrafts()) changePreview(null);
            setCmdOpen(false);
            setOffline(true);
            setLoadFailed(false);
            onError(null);
            return;
          }
        } catch {
          // IndexedDB can be unavailable; surface the original network failure.
        }
      }
      // Any failed refresh (refusal or otherwise) must not leave earlier search hits actionable.
      if (view === 'search') { setHits([]); setSelection(new Set()); }
      setLoadFailed(true);
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reads.current.current(ticket)) setBusy(false);
    }
  }, [folderId, view, term, matchFilter, onError, auth.principal, linkPending, allFiles, lensId]);

  const moreTrash = async () => {
    if (!trashNext || busy || loadingPage || offline) return;
    const ticket = reads.current.take();
    setLoadingPage(true);
    onError(null);
    try {
      const page = await listTrashPage(trashNext);
      if (!reads.current.current(ticket)) return;
      setTrash(rows => appendRows(rows, page.entries));
      setTrashNext(page.next);
    } catch (e: unknown) {
      if (reads.current.current(ticket)) onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reads.current.current(ticket)) setLoadingPage(false);
    }
  };

  const moreFiles = async () => {
    if (!filesNext || busy || loadingPage || offline) return;
    const ticket = reads.current.take();
    setLoadingPage(true);
    onError(null);
    try {
      const page = await listFolderPage(folderId, filesNext);
      if (!reads.current.current(ticket)) return;
      listingDepth.current.files++;
      setFiles(rows => appendRows(rows, page.entries));
      setFilesNext(page.next);
    } catch (e: unknown) {
      if (reads.current.current(ticket)) onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reads.current.current(ticket)) setLoadingPage(false);
    }
  };

  const moreSubtree = async () => {
    if (!subtreeNext || busy || loadingPage || offline) return;
    const ticket = reads.current.take();
    setLoadingPage(true);
    onError(null);
    try {
      const page = await listSubtreeFilesPage(folderId, subtreeNext);
      if (!reads.current.current(ticket)) return;
      listingDepth.current.files++;
      setSubtreeFiles(rows => appendRows(rows, page.entries));
      setSubtreeNext(page.next);
    } catch (e: unknown) {
      if (reads.current.current(ticket)) onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reads.current.current(ticket)) setLoadingPage(false);
    }
  };

  const moreFolders = async () => {
    if (!foldersNext || busy || loadingPage || offline) return;
    const ticket = reads.current.take();
    setLoadingPage(true);
    onError(null);
    try {
      const page = await listFoldersPage(folderId, foldersNext);
      if (!reads.current.current(ticket)) return;
      listingDepth.current.folders++;
      setFolders(rows => appendRows(rows, page.entries));
      setFoldersNext(page.next);
      onError(null);
    } catch (e: unknown) {
      if (reads.current.current(ticket)) onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reads.current.current(ticket)) setLoadingPage(false);
    }
  };

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    const principal = auth.principal;
    if (!principal) return;
    let active = true;
    let refreshing = false;
    let pending = false;
    const refreshLive = async () => {
      if (!active) return;
      if (refreshing) {
        pending = true;
        return;
      }
      refreshing = true;
      try {
        do {
          pending = false;
          void syncMirror(principal).catch(() => {});
          void refreshSource();
          await refreshRef.current(false, true);
          // Use the current view for the trailing read; navigation still owns its tickets.
          // A burst (a source sync lands an item a second) re-reads every few seconds, not nonstop.
          if (active && pending) await new Promise(resolve => setTimeout(resolve, LIVE_REFRESH_GAP_MS));
        } while (active && pending);
      } finally {
        refreshing = false;
      }
    };
    const stop = watchDriveChanges(() => { setChangeCount(n => n + 1); void refreshLive(); });
    return () => {
      active = false;
      stop();
    };
  }, [auth.principal, refreshSource]);

  useEffect(() => {
    // A failure is an answer here: no menu item. It is not worth the shell's banner —
    // nothing the person was trying to do has failed.
    const toSource = linkedToSource();
    forgetSourceLink();
    peopleAccess()
      .then(({ canManage }) => {
        setCanManagePeople(canManage);
        // A link from Connections in v2: settings, at this space's source.
        if (!canManage || !toSource) return;
        setSettingsSignIn(true);
        setSpaceSettingsOpen(true);
      })
      .catch(() => setCanManagePeople(false));
  }, []);

  /** ⌘K / Ctrl-K opens the palette — the shortcut the portal had, and the reason it exists. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setCmdOpen((was) => !was);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    // A pause, not a keystroke: the index is per scope and cheap, but a request per
    // character still races its own answers and the last one to land wins.
    if (linkPending) return;
    if (skipLinkedListing.current && view === 'drive') { setBusy(false); return; }
    const t = setTimeout(() => void refresh(), view === 'search' ? 200 : 0);
    return () => clearTimeout(t);
  }, [refresh, view, linkPending, folderRecovery]);

  /**
   * Switching view, from the rail or from the palette.
   *
   * One function for both, because "go to My Drive" has to mean the same thing however
   * it was asked: back to the ROOT of the drive, not to whichever folder the trail
   * happened to be in when you left for the trash. The palette used to only set the
   * view, so its My Drive left you looking at a subfolder labelled as the root.
   */
  const navigate = useCallback((id: NavId): boolean => {
    if (window.matchMedia?.('(max-width: 767px)').matches && !setPreviewing(null)) return false;
    if (!exitPluginApp()) return false;
    linkNavigation.current++;
    setLinkPending(false);
    if (skipLinkedListing.current) setFolderRecovery(value => value + 1);
    skipLinkedListing.current = false;
    setLinkListingUnavailable(false);
    const alreadyHere = !linkListingUnavailable && (id !== 'drive'
      ? view === id
      : view === 'drive' && folderId === ROOT_FOLDER_ID);
    if (alreadyHere) {
      void refreshRef.current();
      return true;
    }
    // Whatever is in flight belongs to the view being left.
    reads.current.invalidate();
    setTerm('');
    setMatchFilter('all');
    setHits([]);
    setSelection(new Set());
    setBusy(true);
    if (id === 'search') {
      if (view !== 'search') searchOrigin.current = view;
      setView('search');
      return true;
    }
    if (id === 'trash') {
      setView('trash');
      return true;
    }
    setCrumbs([]);
    setFolderId(ROOT_FOLDER_ID);
    if (id === 'shared') {
      setFolders([]);
      setFiles([]);
    }
    setView(id);
    return true;
  }, [exitPluginApp, folderId, view, linkListingUnavailable, setPreviewing]);

  /** A project's folder, from its Research tab: out of the app and into the drive, at that folder. */
  const openProjectFolder = useCallback(async (id: string) => {
    const generation = linkNavigation.current, site = currentSite();
    const folder = await getFolder(id);
    // Somewhere else by the time the folder is read: that is where the reader wants to be.
    if (generation !== linkNavigation.current || openApp.current !== PROJECTS_APP || currentSite() !== site) return;
    if (!navigate('drive')) return;
    setFolderId(folder.id);
    setCrumbs(folder.id === ROOT_FOLDER_ID ? [] : [{ id: folder.id, name: folder.path }]);
  }, [navigate]);

  // The palette advertises G D and G T. Keep those shortcuts out of text fields
  // and drafts, and let the normal navigation guard decide whether to leave.
  useEffect(() => {
    let armed = false;
    let timer: number | undefined;
    const clear = () => { armed = false; window.clearTimeout(timer); };
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (offline || cmdOpen || event.metaKey || event.ctrlKey || event.altKey ||
          target instanceof HTMLElement && (target.closest('input, textarea, select') || target.isContentEditable)) {
        clear();
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'g' && !event.repeat) {
        clear();
        armed = true;
        timer = window.setTimeout(clear, 1000);
        return;
      }
      if (!armed) return;
      clear();
      if (key === 'd' || key === 't') {
        event.preventDefault();
        navigate(key === 'd' ? 'drive' : 'trash');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { clear(); window.removeEventListener('keydown', onKey); };
  }, [cmdOpen, navigate, offline]);

  const open = (folder: DriveFolder | SharedFolder, via: Crumb[] = []) => {
    if (isPlaceholder(folder.id)) return;
    const here = siteList.sites?.find(site => site.current)?.slug ?? currentSite();
    if ('siteSlug' in folder && (folder.current === false || (folder.current == null && here && folder.siteSlug !== here))) {
      openSpaceFolder(folder.siteSlug, folder.id);
      return;
    }
    // The listing on screen belongs to the folder being left; nothing in flight for it
    // may land here.
    if (window.matchMedia?.('(max-width: 767px)').matches && !setPreviewing(null)) return;
    linkNavigation.current++;
    setLinkPending(false);
    if (skipLinkedListing.current) setFolderRecovery(value => value + 1);
    skipLinkedListing.current = false;
    setLinkListingUnavailable(false);
    reads.current.invalidate();
    setSelection(new Set());
    if (view === 'shared') {
      setView('drive');
      setCrumbs([{ id: folder.id, name: folder.path }]);
      setFolderId(folder.id);
      return;
    }
    setCrumbs((c) => [...c, ...via, { id: folder.id, name: folder.name }]);
    setFolderId(folder.id);
  };
  /** The folder a table row stands for, on screen or opened in place, and the way to it. */
  const folderFor = (id: string): { folder: DriveFolder | SharedFolder; via: Crumb[] } | null => {
    const top = folders.find((f) => folderItemId(f) === id);
    if (top) return { folder: top, via: [] };
    const inner = nestedRef.current.get(id);
    return inner?.folder ? { folder: inner.folder, via: inner.via } : null;
  };

  const upTo = (index: number) => {
    if (window.matchMedia?.('(max-width: 767px)').matches && !setPreviewing(null)) return;
    linkNavigation.current++;
    setLinkPending(false);
    if (skipLinkedListing.current) setFolderRecovery(value => value + 1);
    skipLinkedListing.current = false;
    setLinkListingUnavailable(false);
    reads.current.invalidate();
    setSelection(new Set());
    // -1 is the root: the crumb trail holds everything below it.
    setCrumbs((c) => c.slice(0, index + 1));
    setFolderId(index < 0 ? ROOT_FOLDER_ID : crumbs[index]!.id);
  };

  /**
   * Back and Forward. The browser has already moved, so the entry is restored here behind
   * the guards a click would meet, and a refusal puts the address back on the screen.
   * An entry with no state is one this screen never showed: a reload reads it as a link.
   */
  const followHistory = useRef<(entry: DriveEntry | null) => void>(() => {});
  /** The position a refusal stepped back to: its own popstate is not a new move. */
  const returning = useRef<number | null>(null);
  followHistory.current = (entry) => {
    const arrived = window.location.href;
    // Step back to the entry on screen, which keeps the entries after it for Forward.
    // An entry that records no position can only be answered by pushing the screen again.
    const refuse = () => {
      const shown = shownEntry.current;
      const at = storedIndex();
      if (!shown || !shownUrl.current) return;
      if (at !== null && at !== shown.index) { returning.current = shown.index; window.history.go(shown.index - at); }
      else window.history.pushState(shown, '', shownUrl.current);
    };
    const site = new URL(arrived).searchParams.get('site');
    if (site && site !== (cacheSpace ?? currentSite())) {
      // A late no comes while the new space loads; a move made since then owns the address.
      if (!followSpace(site, () => { if (window.location.href === arrived) refuse(); })) refuse();
      return;
    }
    if (!entry) { if (confirmNavigation()) window.location.reload(); else refuse(); return; }
    if (!exitPluginApp() || !setPreviewing(entry.fileId)) { refuse(); return; }
    linkNavigation.current++;
    setLinkPending(false);
    if (skipLinkedListing.current) setFolderRecovery(value => value + 1);
    skipLinkedListing.current = false;
    setLinkListingUnavailable(false);
    // Marked shown first, or the screen catching up would read as a new move.
    shownEntry.current = entry;
    shownUrl.current = window.location.href;
    setCrumbs(entry.crumbs);
    // Set even when the screen already shows them: a link's folder update queued but not yet
    // rendered would otherwise land after this and open the linked folder instead.
    setView(entry.view);
    setFolderId(entry.folderId);
    if (entry.view === view && entry.folderId === folderId && (view !== 'search' || entry.term === term)) return;
    reads.current.invalidate();
    setTerm(entry.term);
    setMatchFilter('all');
    setHits([]);
    setSelection(new Set());
    setBusy(true);
    if (entry.view === 'shared') { setFolders([]); setFiles([]); }
  };
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const state = event.state as Partial<DriveEntry> | null;
      const stepBack = returning.current;
      returning.current = null;
      if (stepBack !== null && state?.index === stepBack) return;
      // A space switch's entry records only a position until its screen fills it in.
      followHistory.current(state && typeof state.folderId === 'string' ? state as DriveEntry : null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useSettled<DrivePatch>('drive', (patch, outcome) => {
    if (outcome.ok) {
      const answered = landed(patch, outcome.value), done = answered ? [answered] : [];
      const here = view === 'drive' ? folderId : null;
      const [first] = done;
      // A new folder can sort onto a page not loaded yet; it must not appear and then vanish.
      if (first?.kind === 'new-folder' && first.folder.parent_id === listingDepth.current.folder) {
        listingDepth.current.reach = [...(listingDepth.current.reach ?? []), first.folder.id];
      }
      if (here !== null) {
        setFolders(rows => patchFolders(rows as DriveFolder[], done, here));
        setFiles(rows => patchRows(rows, done, { kind: 'folder', folderId: here }));
      }
      setTrash(rows => patchRows(rows, done, { kind: 'trash' }));
      setHits(rows => patchRows(rows, done, { kind: 'space' }));
      setSubtreeFiles(rows => patchRows(rows, done, { kind: 'space' }));
      setLensFiles(rows => patchRows(rows, done, { kind: 'space' }));
    }
    // A new folder's stand-in id is gone either way, and so is its place in the selection.
    if (patch.kind === 'new-folder') unselect([patch.folder.id]);
    // Either way the server has the last word, and a read begun before it answered must not.
    void refreshRef.current(false, true);
  });

  const act = async (fn: () => Promise<unknown>) => {
    if (offline) return;
    try {
      await fn();
      // Through the ref: whatever the screen shows NOW, which may not be where this
      // action started.
      await refreshRef.current();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Clicking a column header: same key toggles direction, a new key starts ascending. */
  const onSort = (key: SortKey) => {
    const next: SortState = { key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' };
    setSort(next);
    saveView({ sort: next });
  };

  /** The rows of one kind in the folder holding `id`, as far as the screen has them listed. */
  const siblingsOf = (id: string, kind: 'file' | 'folder'): { name: string }[] => {
    if (view !== 'drive') return [];
    const parent = nestedParents.get(id) ?? folderId;
    if (parent === folderId) return (kind === 'folder' ? folders : files).filter(row => row.id !== id);
    return [...nested.values()].flatMap(row => {
      const found = kind === 'folder' ? row.folder : row.file;
      return found && found.id !== id && nestedParents.get(found.id) === parent ? [found] : [];
    });
  };

  const restore = (item: FileItem) => {
    if (offline) return;
    unselect([item.id]);
    void driveWrites.restore(item);
  };

  /**
   * The table emits action names; this is where they become operations.
   *
   * Only the ones that exist: the table's own menu offers Rename, Move, Delete and Download,
   * and anything it would offer without an operation behind it was removed when the
   * component moved rather than wired to nothing here.
   */
  const onAction = (action: string, item: FileItem) => {
    if ((offline && action !== 'Open') || isPlaceholder(item.id)) return;
    if (action === LABEL_WITH_AI || action === RELABEL_WITH_AI) {
      labelItem(item, action === RELABEL_WITH_AI);
      return;
    }
    if (action === FIND_ENTITIES) {
      findEntitiesIn(item);
      return;
    }
    if (action === 'Open') {
      const found = folderFor(item.id);
      if (found) open(found.folder, found.via);
      else setPreviewing(item.id);
      return;
    }
    if (action === 'Share') {
      // Folders only, and the table only offers it for folders — but an action name is a
      // string, and a file id handed to `list-folder-shares` is a 404 rather than a refusal.
      if (item.isFolder) setSharing({ id: item.id, name: item.name });
      return;
    }
    if (action === 'Rename') {
      setRenaming({ kind: item.isFolder ? 'folder' : 'file', id: item.id, name: item.name });
      return;
    }
    if (action === 'Delete') {
      if (item.isFolder) return;
      // The preview must not stay open on a file that is now in Trash, so it closes first:
      // a declined discard prompt keeps the file where it is rather than trashing it anyway.
      if (previewId.current === item.id && !setPreviewing(null)) return;
      unselect([item.id]);
      void driveWrites.trash(item);
      return;
    }
    if (action === 'Restore') {
      restore(item);
      return;
    }
    if (action === 'Download' && !item.isFolder) {
      const link = document.createElement('a');
      link.href = contentUrl(item.id);
      link.download = item.downloadName ?? item.name;
      document.body.append(link);
      link.click();
      link.remove();
      return;
    }
    if (action === 'Move') {
      const visible = view === 'search' ? visibleHits.map((hit) => itemOf(hit))
        : appendRows([...folders.map(folderItem), ...files.map((file) => itemOf(file))], nestedItems);
      setMoving(selection.has(item.id) ? visible.filter((row) => selection.has(row.id)) : [item]);
    }
  };

  /**
   * Creating and uploading are things you do IN the drive, so they take you there first.
   *
   * Both write into `folderId`, and the trash and search views keep whatever folder you
   * were last in. Pressing New folder while looking at the trash therefore wrote into a
   * folder that was not on screen, and the refresh afterwards reloaded the trash — so the
   * write succeeded, invisibly, somewhere else. Going to My Drive first makes the
   * destination the thing you are looking at, which is the only version of this a person
   * can predict. `navigate` also resets the folder to the root, and the handlers below
   * read `folderId` when they run rather than when they were wired, so the write lands
   * where the screen now is.
   */
  const startWrite = (begin: () => void) => {
    if (offline || linkPending || linkListingUnavailable) return;
    if (view !== 'drive') {
      if (!navigate('drive')) return;
    } else if (!exitPluginApp()) return;
    begin();
  };

  const onUpload = (input: HTMLInputElement) => {
    const chosen = Array.from(input.files ?? []);
    input.value = '';
    if (chosen.length === 0) return;
    if (!offline && !linkPending && !linkListingUnavailable) queueUpload(chosen);
  };
  /** A source that files one document in several folders asks for the others first; the rest queue at once. */
  const queueUpload = (chosen: File[]) => {
    const spaceName = siteList.sites?.find(site => site.current)?.name ?? currentSite() ?? 'This space';
    const destination = [spaceName, ...crumbs.map(crumb => crumb.name)].join('/');
    if (connectorOf(source?.provider).uploads?.alsoIn) setFiling({ folderId, path: crumbs.map(crumb => crumb.name).join('/') || spaceName, destination, files: chosen });
    else uploads.enqueue(folderId, destination, chosen);
  };

  const selectedSpace = siteList.sites?.find(site => site.current);
  const activeSpaceName = selectedSpace ? spaceLabel(selectedSpace) : currentSite() || undefined;
  const rootLabel = activeSpaceName || 'My Drive';
  const currentPin = offlinePins.find(pin => pin.folderId === folderId);
  const currentPinError = pinErrors[`${auth.principal}\n${cacheSpace}\n${folderId}`] ?? null;
  const pinSyncing = pinBusy || (currentPin?.status === 'syncing' && !currentPinError);
  const folderActions = view === 'drive' && !offline && !linkPending && !linkListingUnavailable && !lens;
  const lensLabels = lens ? pathLabels(lensFiles, lens.groupBy, lensPath, lensNames) : [];
  const pageTitle = lens ? lensLabels.at(-1) ?? lens.name : view === 'trash' ? 'Trash' : view === 'search' ? 'Search' : view === 'shared' ? 'Shared with me' : crumbs.at(-1)?.name ?? rootLabel;
  /** Offline with nothing unsaved, the preview is the read-only saved copy, never full screen. */
  const offlinePreview = offline && !hasUnsavedDrafts();
  const previewCovers = previewMode === 'full' && !offlinePreview;
  const pageCount = lens ? (lensPath.length >= lens.groupBy.length ? lensLeaf.length : filesUnder(lensFiles, lens.groupBy, lensPath, lensNames).length) : showingAll ? subtreeFiles.length : view === 'search' ? visibleHits.length : view === 'trash' ? trash.length : shownFolders.length + files.length;
  const saveCurrentFolderOffline = async () => {
    if (!auth.principal || !cacheSpace || pinBusy) return;
    const pin: FolderPin = { principal: auth.principal, space: cacheSpace, folderId,
      name: crumbs.at(-1)?.name ?? rootLabel, status: 'syncing', updatedAt: Date.now() };
    setPinBusy(true); setPinError(pin, null); setPinProgress(null);
    try {
      await setOfflinePin(pin);
      await reloadPins();
      await syncOfflineFolderOnce(pin, undefined, progress => setPinProgress(progress));
    } catch (error) {
      setPinError(pin, error);
    } finally { setPinBusy(false); await reloadPins(); }
  };
  const removeCurrentFolderOffline = async () => {
    if (!auth.principal || !cacheSpace || pinBusy) return;
    const pin = { principal: auth.principal, space: cacheSpace, folderId };
    setPinBusy(true); setPinError(pin, null); setPinProgress(null);
    try { await removeOfflinePin(auth.principal, cacheSpace, folderId); }
    catch (error) { setPinError(pin, error); }
    finally { setPinBusy(false); await reloadPins(); }
  };
  const empty = linkListingUnavailable && view === 'drive' ? (
    <EmptyList icon="folder" title="Folder context unavailable" description="The file preview remains available. Choose My Drive to browse folders you can access." actions={[{ label: 'Retry folder', onClick: () => void refresh(true) }, { label: 'Go to My Drive', onClick: () => navigate('drive') }]} />
  ) : loadFailed ? (
    <EmptyList icon="alert-triangle" title="Couldn't load this view" description="Check the connection and try again."
      actions={[{ label: 'Try again', onClick: () => void refresh() }]} />
  ) : view === 'trash' ? (
    <EmptyList icon="trash" title={trashNext ? "No files on this page" : "Trash is empty"} description={trashNext ? "Load more to continue checking Trash." : "Deleted files will appear here."} />
  ) : view === 'shared' ? (
    <EmptyList icon="folder" title="No folders shared with you" description="Folders shared directly with you from any space will appear here." />
  ) : view === 'search' ? (
    term.trim().length < SEARCH_MIN
      ? <EmptyList icon="search" title="Search this space" description={`Enter at least ${SEARCH_MIN} characters to find files.`} />
      : matchFilter !== 'all' && visibleHits.length === 0
        ? <EmptyList icon="search" title="No matches of this type" description="Try another match type. The selected field is searched directly, returning up to 50 files." actions={[{ label: 'Show all returned matches', onClick: () => changeMatchFilter('all') }]} />
        : <EmptyList icon="search" title={`No matches for “${term.trim()}”`} description="Try another name or phrase from a file." />
  ) : hiddenFolders > 0 ? (
    // While folder pages remain, a later one may hold a folder with files: don't call it final. The
    // listing's own "Load more folders" button sits below this.
    <EmptyList icon="folder" title={foldersNext ? 'Only empty folders so far' : 'Only empty folders here'}
      description={`${hiddenFolders} empty folder${hiddenFolders === 1 ? ' is' : 's are'} hidden.${foldersNext ? ' Load more folders to look further.' : ''}`}
      actions={[{ label: 'Show empty folders', onClick: () => { setHideEmptyFolders(false); saveView({ hideEmptyFolders: false }); } }]} />
  ) : offline ? (
    <EmptyList icon="folder" title="No saved files here" description="This folder has no file names saved for offline browsing." />
  ) : (
    <EmptyList
      icon="folder"
      title={folderId === ROOT_FOLDER_ID ? activeSpaceName ? `${activeSpaceName} is empty` : 'Your drive is empty' : 'This folder is empty'}
      description={mirrored ? syncNote?.text ?? connectorOf(source?.provider).says.emptyFolder : "Create a folder or upload files to get started."}
      actions={[
        ...(mirrored ? [] : [{ label: 'New folder', onClick: () => setCreating(true) }]),
        ...(canUpload ? [{ label: 'Upload files', onClick: () => uploadRef.current?.click() }] : []),
      ]}
    />
  );

  // One menu, in the desktop rail and the phone's sheet; the sheet closes before a dialog opens.
  const accountMenu = (compact: boolean, beforeOpen?: () => void) => {
    const opening = (open: (value: boolean) => void) => () => { beforeOpen?.(); open(true); };
    return <AccountMenu
      auth={auth}
      compact={compact}
      offline={offline}
      onSignIn={onSignIn}
      onSignOut={onSignOut}
      onOpenViewers={opening(setViewersOpen)}
      onOpenAppPasswords={offline ? undefined : opening(setAppPasswordsOpen)}
      onOpenPeople={canManagePeople && !offline ? opening(setPeopleOpen) : undefined}
    />;
  };

  return (
    <NameModeContext.Provider value={names}>
    <AiLabelContext.Provider value={aiLabel && !offline}>
    <EntityExtractionContext.Provider value={aiExtract && !offline}>
    <div className="flex min-h-0 flex-1">
      <div className="hidden md:block">
        <Sidebar
          active={activePluginId ? null : view}
          onNavigate={navigate}
          onNewFolder={mirrored ? undefined : () => startWrite(() => setCreating(true))}
          onUpload={canUpload ? () => startWrite(() => uploadRef.current?.click()) : undefined}
          creators={mirrored ? [] : creators}
          onCreate={startCreate}
          offline={offline}
          writeBlocked={linkPending || linkListingUnavailable}
          sites={siteList.sites}
          failed={siteList.failed}
          onSpaces={() => setSpacesOpen(true)}
          pluginApps={pluginApps}
          activePluginId={activePluginId}
          onOpenPlugin={id => { if (!confirmDiscardDrafts()) return; changePreview(null); setActivePluginId(id); }}
          onCreateSpace={canManagePeople && !offline ? () => setCreateSpaceOpen(true) : undefined}
          canManageSpace={canManagePeople}
          onSpaceSettings={() => setSpaceSettingsOpen(true)}
          onFlows={() => setFlowsOpen(true)}
          onSuggestions={() => setSuggestionsOpen(true)}
          onSpaceMembers={() => setPeopleOpen(true)}
          onSpacePlugins={() => setViewersOpen(true)}
          account={compact => accountMenu(compact)}
          onRetry={siteList.retry}
        />
      </div>

      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" showCloseButton className="w-[min(20rem,85vw)] gap-0 p-0 md:hidden">
          <SheetTitle className="sr-only">Drive navigation</SheetTitle>
          <Sidebar
            mobile
            active={activePluginId ? null : view}
            onNavigate={(id) => { if (navigate(id)) setMobileNavOpen(false); }}
            onNewFolder={mirrored ? undefined : () => { setMobileNavOpen(false); startWrite(() => setCreating(true)); }}
            onUpload={canUpload ? () => { setMobileNavOpen(false); startWrite(() => uploadRef.current?.click()); } : undefined}
            creators={mirrored ? [] : creators}
            onCreate={key => { setMobileNavOpen(false); startCreate(key); }}
            offline={offline}
            writeBlocked={linkPending || linkListingUnavailable}
            sites={siteList.sites}
            failed={siteList.failed}
            onSpaces={() => { setMobileNavOpen(false); setSpacesOpen(true); }}
            pluginApps={pluginApps}
            activePluginId={activePluginId}
            onOpenPlugin={id => { if (!confirmDiscardDrafts()) return; changePreview(null); setActivePluginId(id); setMobileNavOpen(false); }}
            onCreateSpace={canManagePeople && !offline ? () => { setMobileNavOpen(false); setCreateSpaceOpen(true); } : undefined}
            canManageSpace={canManagePeople}
            onSpaceSettings={() => { setMobileNavOpen(false); setSpaceSettingsOpen(true); }}
            onFlows={() => { setMobileNavOpen(false); setFlowsOpen(true); }}
            onSuggestions={() => { setMobileNavOpen(false); setSuggestionsOpen(true); }}
            onSpaceMembers={() => { setMobileNavOpen(false); setPeopleOpen(true); }}
            onSpacePlugins={() => { setMobileNavOpen(false); setViewersOpen(true); }}
            account={compact => accountMenu(compact, () => setMobileNavOpen(false))}
            onRetry={siteList.retry}
          />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
      <Topbar
        breadcrumb={activeBuiltin ? [activeBuiltin.label] : activePlugin ? [pluginManifest(activePlugin).name] : view === 'trash' ? ['Trash'] : view === 'search' ? ['Search'] : view === 'shared' ? ['Shared with me'] : lens ? [rootLabel, lens.name, ...lensLabels] : [rootLabel, ...crumbs.map((c) => c.name)]}
        spaceName={activeSpaceName}
        onOpenSpaces={() => setSpacesOpen(true)}
        // The topbar counts the root as crumb 0; `upTo` counts it as -1.
        onCrumbClick={view === 'drive' ? (index) => lens ? setLensPath(path => path.slice(0, Math.max(0, index - 1))) : upTo(index - 1) : undefined}
        onOpenMenu={() => setMobileNavOpen(true)}
        onOpenCmd={() => setCmdOpen(true)}
        onUpload={canUpload ? () => startWrite(() => uploadRef.current?.click()) : undefined}
        onRefresh={() => { void refreshSource(); void refresh(true); }}
        syncing={busy}
        offline={offline}
        writeBlocked={linkPending || linkListingUnavailable}
        onSignIn={auth.user ? undefined : onSignIn}
        processing={processing.list ? <ProcessingButton active={processing.list.active} onClick={() => setProcessingOpen(true)} /> : undefined}
      />
      <SaveFailures />
      <ProcessingPanel
        open={processingOpen}
        onOpenChange={setProcessingOpen}
        list={processing.list}
        error={processing.error}
        onOpenFile={(fileId) => {
          if (activePluginId) { if (!exitPluginApp()) return; changePreview(fileId); }
          else if (!setPreviewing(fileId)) return;
          setProcessingOpen(false);
        }}
      />

      {linkMessage ? <p role="status" className="px-4 py-2 text-sm">{linkMessage}</p> : null}
      <input
        ref={uploadRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => onUpload(e.currentTarget)}
      />

      {uploads.panel}

      <CommandPalette
        open={cmdOpen}
        offline={offline}
        onOpenChange={setCmdOpen}
        files={offline ? folders.map(folderItem) : [...folders.map(folderItem), ...files.map((file) => itemOf(file))]}
        sites={siteList.sites ?? []}
        onOpenSpace={offline ? undefined : openSpace}
        pluginApps={pluginApps}
        onOpenPlugin={offline ? undefined : id => { if (!confirmDiscardDrafts()) return false; changePreview(null); setActivePluginId(id); return true; }}
        onManageSpaces={() => setSpacesOpen(true)}
        onManagePlugins={offline ? undefined : () => setViewersOpen(true)}
        onShowAllResults={offline ? undefined : query => {
          const sameSearch = view === 'search' && term === query && matchFilter === 'all' && !linkListingUnavailable;
          if (!navigate('search')) return false;
          if (sameSearch) {
            // navigate already refreshed these exact results; invalidating that read
            // would leave no changed dependency to start another one.
            setSelection(new Set());
            return true;
          }
          reads.current.invalidate();
          setMatchFilter('all');
          setSelection(new Set());
          setHits([]);
          setBusy(query.length >= SEARCH_MIN);
          setTerm(query);
          return true;
        }}
        onNavigate={(id) => navigate(id === 'trash' ? 'trash' : id === 'shared' ? 'shared' : id === 'search' ? 'search' : 'drive')}
        onOpenFile={(item) => {
          // The palette lists folders too, and a folder is entered rather than previewed —
          // the panel would open on an id `get-file` cannot resolve.
          const folder = folders.find((f) => folderItemId(f) === item.id);
          if (folder) {
            if (!exitPluginApp()) return false;
            open(folder);
          } else if (activePluginId) {
            if (!exitPluginApp()) return false;
            changePreview(item.id);
          } else return setPreviewing(item.id);
        }}
        onUpload={offline || linkPending || linkListingUnavailable || !canUpload ? undefined : () => startWrite(() => uploadRef.current?.click())}
      />

      {/* The one scrolling region: the rail and the topbar stay put. */}
      <div className="flex min-h-0 flex-1 gap-4 overflow-auto p-3 sm:px-8 sm:pb-8 sm:pt-[22px]">
      {activeBuiltin ? (activeBuiltin.id === TASKS_APP ? <TasksView key={liveSpace} sites={siteList.sites} />
        : activeBuiltin.id === PROJECTS_APP ? <ProjectsView key={liveSpace} onOpenFolder={offline ? undefined : openProjectFolder} />
        : activeBuiltin.id === STORE_APP ? <StoreView key={liveSpace} />
        : <CalendarView key={liveSpace} />)
      : activePluginId ? <section className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
        <div className="flex items-center gap-2 border-b px-4 py-3"><Icon name="plugin" size={18} /><h2 className="min-w-0 flex-1 truncate font-medium">{activePlugin ? pluginManifest(activePlugin).name : 'Plugin unavailable'}</h2><Button size="sm" variant="outline" onClick={() => exitPluginApp()}>Back to drive</Button></div>
        {activePlugin ? <div className="min-h-0 flex-1"><SandboxPlugin plugin={activePlugin} /></div> : <p role="alert" className="p-4 text-sm text-muted-foreground">This plugin is no longer enabled in this space.</p>}
      </section> : <>
      <FileDropZone disabled={offline || linkPending || linkListingUnavailable || view !== 'drive'}
        destination={crumbs.at(-1)?.name ?? siteList.sites?.find(site => site.current)?.name ?? 'this space'}
        onError={onError}
        onFiles={queueUpload}>
      {offline ? (
        <p role="status" className="mb-3 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          Offline — showing saved names. Saved file copies can open read-only; changes and search are unavailable.
        </p>
      ) : null}
      {/* The page header, as the portal had it: what you are looking at on the left, what
          you can do with it on the right. Folder actions are compact so they read as tools
          on the folder rather than a banner across the space. */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-[22px] font-semibold tracking-tight">{pageTitle}</h1>
          <div className="mt-0.5 whitespace-nowrap font-mono text-[13px] text-muted-foreground">
            {pageCount} item{pageCount === 1 ? '' : 's'}{selection.size > 0 ? ` · ${selection.size} selected` : ''}
          </div>
        </div>
        <div className="flex-1" />
        {folderActions ? <>
          <CurrentFolderShare folderId={folderId} onShare={setSharing} />
          {siteList.sites?.find(site => site.current)?.slug || currentSite() ? <CopyFolderLink key={folderId} folderId={folderId}
            site={siteList.sites?.find(site => site.current)?.slug ?? currentSite() ?? undefined} compact /> : null}
          {cacheSpace && auth.principal ? <>
            <Button size="sm" variant={currentPin?.status === 'ready' && !currentPinError ? 'secondary' : 'outline'} className="gap-1.5"
              disabled={pinSyncing}
              aria-label={pinSyncing ? 'Saving offline…' : currentPin?.status === 'ready' ? 'Remove offline copy' : currentPin ? 'Retry offline download' : 'Make available offline'}
              title={currentPin?.status === 'ready' && !currentPinError ? `Saved for offline reading on this device · updated ${new Date(currentPin.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Click to remove.` : undefined}
              onClick={() => void (currentPin?.status === 'ready' ? removeCurrentFolderOffline() : saveCurrentFolderOffline())}>
              <Icon name={currentPin && currentPin.status !== 'ready' && !pinSyncing ? 'alert-triangle' : 'cloud'} size={14} />
              <span className="hidden sm:inline">{pinSyncing ? 'Saving offline…' : currentPin?.status === 'ready' ? 'Available offline' : currentPin ? 'Retry offline' : 'Make available offline'}</span>
            </Button>
            {currentPin?.status === 'ready' && !currentPinError ? <span role="status" className="sr-only">
              Saved for offline reading on this device · updated <time dateTime={new Date(currentPin.updatedAt).toISOString()}>{new Date(currentPin.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
            </span> : null}
            {currentPin && currentPin.status !== 'ready' ? <Button size="sm" variant="ghost" disabled={pinBusy} onClick={() => void removeCurrentFolderOffline()}>Remove pin</Button> : null}
          </> : null}
        </> : null}
        <div className="relative">
          <Icon
            name="search"
            className="pointer-events-none absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={term}
            disabled={offline}
            placeholder="Search this space"
            aria-label="Search this space"
            className="h-8 w-44 pl-8 sm:w-56"
            onChange={(e) => {
              const next = e.currentTarget.value;
              // FIRST, before the debounce is even scheduled: the request for the
              // previous term is in flight and still holds the ticket until then.
              reads.current.invalidate();
              setMatchFilter('all');
              setTerm(next);
              setSelection(new Set());
              // The previous term's hits are wrong the moment the box changes, so they
              // go now rather than lingering until the next answer lands. With `busy`
              // set, the list says "Loading…" instead of "No matches" for a search
              // that has not run yet.
              setHits([]);
              setBusy(next.trim().length >= SEARCH_MIN);
              // Emptying the box returns to where you were, rather than leaving an
              // empty result list that looks like "nothing here".
              if (view !== 'search' && next.trim()) searchOrigin.current = view;
              linkNavigation.current++;
              setLinkPending(false);
              setView(next.trim() ? 'search' : searchOrigin.current);
            }}
          />
        </div>

        {view === 'drive' && !offline && spaceViews && (spaceViews.views.length || spaceViews.canManage) ? (
          <ViewPicker
            spaceViews={spaceViews}
            choice={viewChoice}
            active={lens?.id ?? null}
            onChoose={choice => {
              saveViewChoice(liveSpace ?? currentSite(), choice);
              setViewChoice(choice);
              setLensPath([]);
              setSelection(new Set());
              // A view is the space's front page: choosing one goes there.
              if (activeView(choice, spaceViews) && folderId !== ROOT_FOLDER_ID) upTo(-1);
            }}
            onEdit={spaceViews.canManage ? () => setSpaceSettingsOpen(true) : undefined}
          />
        ) : null}

        {view === 'drive' && !offline && !lens ? (
          <Button
            variant={showingAll ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={showingAll}
            aria-label="Files with folders as tags"
            title="Files with folders as tags"
            onClick={() => {
              listingDepth.current = { folder: folderId, files: 1, folders: 1 };
              setSelection(new Set());
              setAllFiles(on => !on);
            }}
          >
            <Icon name="tag" className="size-4" />
          </Button>
        ) : null}

        {view === 'drive' && !offline && !showingAll && !lens ? (
          // One click either way, in plain sight: a setting tucked into a menu read as fixed.
          <Button
            variant={hideEmptyFolders ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={hideEmptyFolders}
            aria-label="Hide empty folders"
            title={hideEmptyFolders ? 'Empty folders are hidden. Click to show them.' : 'Hide folders with nothing in them'}
            onClick={() => {
              const on = !hideEmptyFolders;
              // A hidden folder must not stay selected out of sight.
              setSelection(new Set());
              setHideEmptyFolders(on);
              saveView({ hideEmptyFolders: on });
            }}
          >
            <Icon name={hideEmptyFolders ? 'eye-off' : 'eye'} className="size-4" />
            <span className="hidden md:inline">Empty folders</span>
          </Button>
        ) : null}

        {view !== 'shared' ? (
          // Better names (a person's pin, else Document AI's suggestion) or the names files came with.
          <Button
            variant={names === 'original' ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={names === 'original'}
            aria-label="Show original names"
            title={names === 'original' ? 'Showing the names files came with. Click to show better names.' : 'Showing better names where there are any. Click to show the names files came with.'}
            onClick={() => {
              const next: NameMode = names === 'original' ? 'better' : 'original';
              setNames(next);
              saveView({ names: next });
            }}
          >
            <Icon name={names === 'original' ? 'note' : 'sparkles'} className="size-4" />
            <span className="hidden md:inline">{names === 'original' ? 'Original names' : 'Better names'}</span>
          </Button>
        ) : null}

        {showingAll || lens ? null : <Button
          variant="outline"
          size="sm"
          onClick={() => {
            const next = layout === 'list' ? 'grid' : 'list';
            setLayout(next);
            saveView({ layout: next });
          }}
          aria-label={layout === 'list' ? 'Switch to grid' : 'Switch to list'}
        >
          <Icon name={layout === 'list' ? 'grid' : 'list'} className="size-4" />
        </Button>}
            </div>
      {folderActions && cacheSpace && auth.principal && currentPin?.status === 'partial' ? <p role="status" className="-mt-2 mb-3 text-xs text-muted-foreground">Some files are saved offline. Retry to complete this folder.</p> : null}
      {folderActions && cacheSpace && auth.principal && currentPin?.status === 'error' ? <p role="status" className="-mt-2 mb-3 text-xs text-muted-foreground">Offline download incomplete. Retry to save this folder.</p> : null}
      {source?.signIn && view === 'drive' && !offline ? <SourceSignInBanner signIn={source.signIn} provider={source.provider} waiting={source.waiting} onSignIn={canManagePeople ? () => { setSettingsSignIn(true); setSpaceSettingsOpen(true); } : undefined}/> : null}
      {mirrored && !source?.signIn && view === 'drive' && !allFiles && !offline && !lens ? <FolderFreshness refresh={freshness.refresh} asking={freshness.asking} stalled={freshness.stalled} label={sourceLabel(source?.provider)} onCheck={freshness.check} /> : null}
      {labelNotice ? <p role="status" className="-mt-2 mb-3 flex items-center gap-2 text-xs text-muted-foreground">
        <Icon name="sparkles" className="size-3.5" />{labelNotice.text}
        <button type="button" className="ml-auto underline" onClick={() => setProcessingOpen(true)}>See progress</button>
        {labelNotice.more ? <button type="button" className="underline" disabled={offline} onClick={labelNotice.more}>Continue</button> : null}
        <button type="button" className="underline" onClick={() => setLabelNotice(null)}>Dismiss</button>
      </p> : null}
      {pinBusy && pinProgress ? <p role="status" className="-mt-2 mb-3 text-xs text-muted-foreground">Saving {pinProgress.files} files in {pinProgress.folders} folders for offline reading…</p> : null}
      {currentPinError ? <p role="alert" className="-mt-2 mb-3 text-xs text-destructive">Offline copy incomplete: {currentPinError}</p> : null}

      {/* Always rendered at one height, so nothing above the rows appears on select: a
          selection that pushed the table down made a double-click's second click miss. */}
      <div data-selection-bar className={`mb-3 flex h-10 items-center gap-2 overflow-x-auto whitespace-nowrap rounded border px-2 text-sm ${selection.size ? 'border-border' : 'border-transparent'}`}>
        <SelectionSummary selection={selection} items={view === 'search' ? previewFiles.map(file => itemOf(file)) : view === 'trash' ? trash.map(file => itemOf(file)) : [...folders.map(folderItem), ...files.map(file => itemOf(file)), ...(view === 'drive' ? nestedItems : [])]} onClear={() => setSelection(new Set())} />
        <span ref={setBulkTrigger} className="contents" />
        {(view === 'drive' || view === 'search') && !mirrored && (view === 'drive' ? appendRows(previewFiles, nestedFiles) : previewFiles).some(file => selection.has(file.id)) ? <Button variant="outline" size="sm" disabled={offline || busy} onClick={() => {
          setMoving((view === 'drive' ? appendRows(previewFiles, nestedFiles) : previewFiles).filter(file => selection.has(file.id)).map(file => itemOf(file)));
        }}>Move selected files…</Button> : null}
      </div>

      <BulkTrash trigger={bulkTrigger} contextKey={`${view}:${folderId}:${term}`} beforeTrash={ids => !previewId.current || !ids.includes(previewId.current) || setPreviewing(null)} visible={(view === 'drive' || view === 'search') && !mirrored} files={(view === 'search' ? visibleHits : listedFiles).filter(file => selection.has(file.id))} disabled={offline || busy} onTrashed={async ids => {
        unselect(ids);
        await refreshRef.current();
      }} />

      <BulkRestore trigger={bulkTrigger} visible={view === 'trash' && !mirrored} files={trash.filter(file => selection.has(file.id))} disabled={offline || busy} onRestored={async ids => {
        unselect(ids);
        await refreshRef.current();
      }} />

      {view === 'search' ? (
        <> {term.trim().length >= SEARCH_MIN ? <SearchMatchFilter hits={hits} value={matchFilter} busy={busy} onChange={changeMatchFilter} /> : null}
        <FileTable
          searchQuery={term.trim()}
          files={sorted(visibleHits, sort, names).map((hit) => ({ ...mark(itemOf(hit)), snippet: hit.snippet ?? undefined, description: hit.snippet || (hit.via === 'content' ? 'Matched inside the document' : hit.via === 'metadata' ? 'Matched in description or labels' : 'Matched in the name') }))}
          selection={selection}
          onSelectionChange={setSelection}
          onOpen={(item) => setPreviewing(item.id)}
          sort={sort}
          onSort={onSort}
          view={layout}
          onAction={onAction}
          mirrored={mirrored}
          pluginMenuItems={() => []}
          loading={busy}
          empty={empty}
        />
        </>
      ) : view === 'trash' ? (
        <FileTable
          files={sorted(trash, sort, names).map((file) => mark(itemOf(file)))}
          trashed
          selection={selection}
          onSelectionChange={setSelection}
          onOpen={restore}
          sort={sort}
          onSort={onSort}
          view={layout}
          onAction={onAction}
          mirrored={mirrored}
          pluginMenuItems={() => []}
          loading={busy}
          empty={empty}
        />
      ) : lens && spaceViews ? (
        // A failed read is the error and its retry, never "No documents here" over stale or no rows.
        loadFailed ? empty : <SpaceViewBrowser
          view={lens}
          files={lensFiles}
          categories={spaceViews.categories}
          path={lensPath}
          onPath={path => { setLensPath(path); setSelection(new Set()); }}
          toRow={rows => sorted(rows as SubtreeFile[], sort, names).map(file => ({ ...itemOf(file, file.mime), category: file.folder_path, labels: file.labels }))}
          onOpen={id => setPreviewing(id)}
          loading={busy}
          more={lensMore}
          sort={sort}
          onSort={onSort}
          onLabelsChanged={(id, labels) => setLensFiles(rows => rows.map(row => row.id === id ? { ...row, labels } : row))}
        />
      ) : showingAll ? (
        <AllFilesTable
          key={folderId}
          more={subtreeNext !== null}
          files={sorted(subtreeFiles, sort, names).map((file) => ({ ...itemOf(file), category: file.folder_path, labels: file.labels }))}
          below={folderId === ROOT_FOLDER_ID ? null : crumbs.at(-1)?.name ?? null}
          sort={sort}
          onSort={onSort}
          onOpen={(id) => setPreviewing(id)}
          loading={busy}
          onLabelsChanged={offline ? undefined : (id, labels) => setSubtreeFiles(rows => rows.map(row => row.id === id ? { ...row, labels } : row))}
        />
      ) : (
        <FileTable
          files={listed}
          selection={selection}
          onSelectionChange={setSelection}
          onOpen={(item) => {
            const found = folderFor(item.id);
            if (found) open(found.folder, found.via);
            else setPreviewing(item.id);
          }}
          sort={sort}
          onSort={onSort}
          view={layout}
          onAction={onAction}
          mirrored={mirrored}
          // Shared folders belong to other spaces; only the drive's own folders open in place.
          tree={view === 'drive' ? folderTree : undefined}
          // Drag a file onto a folder: the move the platform's relink makes safe (#75).
          onMove={offline || view !== 'drive' || mirrored ? undefined : (item, folder) => {
            if (isPlaceholder(item.id) || isPlaceholder(folder.id)) return;
            unselect([item.id]);
            void driveWrites.move(item, folder);
          }}
          pluginMenuItems={() => []}
          previewOpen={previewing !== null}
          loading={busy}
          readOnly={offline || view === 'shared'}
          empty={empty}
        />
      )}
      {view === 'trash' && !offline && trashNext ? (
        <Button variant="outline" size="sm" disabled={busy || loadingPage} onClick={() => void moreTrash()}>
          {loadingPage ? 'Loading Trash…' : 'Load more Trash'}
        </Button>
      ) : null}
      {showingAll && subtreeNext ? (
        <Button variant="outline" size="sm" disabled={busy || loadingPage} onClick={() => void moreSubtree()}>
          {loadingPage ? 'Loading files…' : 'Load more files'}
        </Button>
      ) : null}
      {view === 'drive' && !offline && filesNext ? (
        <Button variant="outline" size="sm" disabled={busy || loadingPage} onClick={() => void moreFiles()}>
          {loadingPage ? 'Loading files…' : 'Load more files'}
        </Button>
      ) : null}
      {view === 'drive' && !offline && foldersNext ? (
        <Button variant="outline" size="sm" disabled={busy || loadingPage} onClick={() => void moreFolders()}>
          {loadingPage ? 'Loading folders…' : 'Load more folders'}
        </Button>
      ) : null}
      </FileDropZone>

      {previewing ? (
        <div
          style={{ [PREVIEW_WIDTH_VAR]: `${previewWidth}px` } as CSSProperties}
          className={previewCovers
            ? 'fixed inset-x-0 bottom-0 top-14 z-20 bg-background md:inset-0 md:z-40'
            : 'fixed inset-x-0 bottom-0 top-14 z-20 bg-background md:relative md:inset-auto md:z-auto md:w-[var(--preview-w)] md:min-w-80 md:max-w-[calc(100vw-35rem)] md:shrink-0'}>
          {previewCovers ? null : <PreviewResizeHandle width={previewWidth} onChange={setPreviewWidth} />}
          {offlinePreview ? cacheSpace && auth.principal && listedFiles.find(file => file.id === previewing) ? <OfflinePreview
            file={listedFiles.find(file => file.id === previewing)!}
            principal={auth.principal}
            space={cacheSpace}
            onClose={() => setPreviewing(null)}
          /> : <p role="status" className="p-4 text-sm">Saved file details are unavailable. Reconnect to open this file.</p> : <PreviewPanel
            fileId={previewing}
            navigation={previewNavigation}
            listed={listedPreview && { name: listedPreview.name, currentVersionId: listedPreview.current_version_id }}
            onChanged={() => void refresh()}
            onClose={() => setPreviewing(null)}
            onError={onError}
            onSavingChange={onPreviewSaving}
            mode={previewMode}
            onModeChange={setPreviewMode}
            canRename={!mirrored}
            emptyMessage={source?.provider === 'canopy.s3' ? S3_ONLY_MESSAGE : undefined}
          />}
        </div>
      ) : null}
      </>}
      </div>{/* scrolling region */}
      </div>{/* the column beside the rail */}

      <FlowsDialog open={flowsOpen} onOpenChange={setFlowsOpen} here={liveSpace} onOpenFile={fileId => {
        if (activePluginId) { if (!exitPluginApp()) return false; changePreview(fileId); }
        else if (!setPreviewing(fileId)) return false;
      }} />
      <SuggestionsDialog open={suggestionsOpen && !offline} onOpenChange={setSuggestionsOpen} onOpenFile={fileId => {
        if (activePluginId) { if (!exitPluginApp()) return; changePreview(fileId); }
        else if (!setPreviewing(fileId)) return;
        setSuggestionsOpen(false);
      }} />
      <SpaceSettingsDialog open={spaceSettingsOpen} signIn={settingsSignIn} onOpenChange={open => { setSpaceSettingsOpen(open); if (!open) setSettingsSignIn(false); }} onSaved={() => { siteList.retry(); setSourceTick(tick => tick + 1); }} />
      <CreateSpaceDialog open={createSpaceOpen} onOpenChange={setCreateSpaceOpen} onCreated={openSpace} />
      <SpacesDialog open={spacesOpen} onOpenChange={setSpacesOpen} sites={siteList.sites} failed={siteList.failed} onRetry={siteList.retry} offline={offline} canManage={canManagePeople} onSettings={() => setSpaceSettingsOpen(true)} onCreate={() => setCreateSpaceOpen(true)} onMembers={() => setPeopleOpen(true)} />
      <AppPasswordsDialog open={appPasswordsOpen && !offline} onOpenChange={setAppPasswordsOpen} />
      <PluginManagement open={viewersOpen} onOpenChange={setViewersOpen} spaceName={activeSpaceName} onOpenApp={id => { changePreview(null); setActivePluginId(id); }} />

      <PeopleDialog open={peopleOpen} onOpenChange={setPeopleOpen} />

      <ShareDialog folder={sharing} onClose={() => setSharing(null)} me={auth.principal} />

      {filing ? <CategoryUploadDialog files={filing.files} primary={{ id: filing.folderId, path: filing.path }}
        onCancel={() => setFiling(null)}
        onUpload={alsoIn => { uploads.enqueue(filing.folderId, filing.destination, filing.files, alsoIn); setFiling(null); }} /> : null}

      {moving ? <MoveDialog items={moving} sourceFolderId={view === 'drive' ? folderId : null}
        parents={view === 'drive' ? nestedParents : undefined}
        onClose={() => setMoving(null)} onMoved={async ids => {
          unselect(ids);
          await refreshRef.current();
        }} /> : null}

      {creating ? (
        <NameDialog
          title="New folder"
          initial=""
          confirm="Create"
          onCancel={() => setCreating(false)}
          onConfirm={async (name) => {
            if (offline) throw new Error(OFFLINE_WRITE);
            const refusal = nameRefusal(name, 'folder', folders);
            if (refusal) throw new Error(refusal);
            setCreating(false);
            void driveWrites.newFolder(folderId, name);
          }}
        />
      ) : null}

      {creatingFile ? (
        <NameDialog
          title={`New ${creatingFile.label.toLocaleLowerCase()}`}
          initial={creatingFile.defaultName}
          confirm="Create"
          onCancel={() => setCreatingFile(null)}
          onConfirm={async (base) => {
            if (offline) throw new Error(OFFLINE_WRITE);
            const { extension, template, mime } = creatingFile;
            const name = base.toLocaleLowerCase().endsWith(extension.toLocaleLowerCase()) ? base : `${base}${extension}`;
            const created = await createFile(folderId, name, template ?? '', mime);
            setCreatingFile(null);
            // Open what was just made, so "New" lands in the plugin's editor.
            void refreshRef.current().then(() => { setPreviewing(created.id); })
              .catch(error => onError(error instanceof Error ? error.message : String(error)));
          }}
        />
      ) : null}

      {renaming ? (
        <NameDialog
          title={renaming.kind === 'folder' ? 'Rename folder' : 'Rename file'}
          initial={renaming.name}
          confirm="Rename"
          onCancel={() => setRenaming(null)}
          onConfirm={async (name) => {
            if (offline) throw new Error(OFFLINE_WRITE);
            const target = renaming;
            const refusal = nameRefusal(name, target.kind, siblingsOf(target.id, target.kind));
            if (refusal) throw new Error(refusal);
            setRenaming(null);
            if (name !== target.name) void driveWrites.rename({ ...target, isFolder: target.kind === 'folder' }, name);
          }}
        />
      ) : null}
    </div>
    </EntityExtractionContext.Provider>
    </AiLabelContext.Provider>
    </NameModeContext.Provider>
  );
}

/** What a "Label with AI" request did, in words: labels show up as each run finishes. */
export function labelNoticeFor(item: { name: string; isFolder: boolean }, result: LabelResult): string {
  if (!item.isFolder) return `Labelling “${item.name}”. Its label and description appear in a minute or so.`;
  const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
  if (result.queued === 0) {
    return result.skipped ? `Every file in “${item.name}” already has a label. Use “${RELABEL_WITH_AI}” to label them again.` : `“${item.name}” has no files to label.`;
  }
  return `Labelling ${files(result.queued)} in “${item.name}”.`
    + (result.skipped ? ` ${files(result.skipped)} already had labels or can’t be read.` : '')
    + (result.more ? ' More are waiting: continue to queue the next batch.' : '');
}

/** What "Find people and companies" queued, in words: suggestions show up as each file is read. */
export function extractNoticeFor(item: { name: string; isFolder?: boolean }, result: LabelResult): string {
  if (item.isFolder === false) return `Reading “${item.name}” for people and companies. Suggestions appear in Suggestions in a minute or two.`;
  const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
  if (result.queued === 0) return `“${item.name}” has no files to read.`;
  return `Reading ${files(result.queued)} in “${item.name}” for people and companies. Files already read are skipped, and suggestions appear in Suggestions as each one finishes.`
    + (result.skipped ? ` ${files(result.skipped)} can’t be read.` : '')
    + (result.more ? ' More are waiting: continue to queue the next batch.' : '');
}

function EmptyList({ icon, title, description, actions = [] }: {
  icon: string;
  title: string;
  description: string;
  actions?: Array<{ label: string; onClick: () => void }>;
}) {
  return (
    <div role="status" className="flex min-h-56 flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center">
      <Icon name={icon} size={24} className="mb-3 text-muted-foreground" />
      <h2 className="text-sm font-medium">{title}</h2>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">{description}</p>
      {actions.length > 0 && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {actions.map((action, index) => (
            <Button key={action.label} size="sm" variant={index === 0 ? 'default' : 'outline'} onClick={action.onClick}>
              {action.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Dates as the portal shows them: relative while it is useful, absolute after. */
function when(iso: string): string {
  const then = new Date(iso).getTime();
  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(iso).toLocaleDateString();
}
