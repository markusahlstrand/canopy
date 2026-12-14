/**
 * Projects: the space's bigger undertakings — building a deck, laying artificial grass — each with
 * its tasks, the things it needs bought, a folder for research, and a simple timeline.
 *
 * Nothing here is stored apart: a project's tasks are tasks, its things to buy are items on its own
 * shopping list, and its research is a folder of the space's drive. The index and the page are
 * drawn from this device's copy (`refreshShopping` saves the projects), so they open offline too;
 * making or changing a project needs the server.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, Progress,
  Tabs, TabsContent, TabsList, TabsTrigger, cn,
} from '@canopy/ui';
import { PROJECT_STATUSES, projectDatesProblem } from '@canopy/scope-drive/spec/model';
import {
  ApiError, createProject, currentSite, deleteProject, listSubtreeFilesPage, updateProject, uploadFile,
  type NewProject, type Project, type ProjectStatus, type SubtreeFile,
} from './api';
import { FIELD, TasksView } from './tasks-view';
import {
  projectChanged, projectRemoved, READ_AGAIN_MS, refreshShopping, refreshTasks, savedSchedules, spaceKey, stillShown, toDo, unreachable, useRevalidation, useSchedule,
  writeOrigin, type WriteOrigin,
} from './schedule-store';
import { patchTasks } from './schedule-writes';
import { usePatches, useSettled } from './pending-writes';
import { confirmDiscardDrafts, useUnsavedDraft } from './drafts';
import type { SchedulePatch } from './schedule-writes';
import { SavedCopyNote } from './saved-copy-note';
import { formatDay, today } from './schedule-dates';
import { timelineOf } from './project-timeline';

export const STATUS_NAMES: Record<ProjectStatus, string> = { planned: 'Planned', active: 'In progress', paused: 'Paused', done: 'Done' };
const STATUS_STYLE: Record<ProjectStatus, string> = {
  planned: 'bg-muted text-muted-foreground',
  active: 'bg-primary/15 text-primary',
  paused: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  done: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
};
const EMOJIS = ['🏡', '🔨', '🪚', '🌿', '🎨', '🛋️', '🧰', '🚿', '💡', '🧺'];
const COLORS = ['#3f7d4e', '#2f6f9f', '#b5651d', '#9c3d54', '#6b5b95', '#5f6b6d'];

/** Active first, then planned, paused and done; by name within each. */
const ORDER: Record<ProjectStatus, number> = { active: 0, planned: 1, paused: 2, done: 3 };
export const sortProjects = (projects: readonly Project[]): Project[] =>
  [...projects].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));

const errorText = (error: unknown, doing: string): string =>
  unreachable(error) ? `Couldn’t reach the server, so the project wasn’t ${doing}. Try again when you’re back online.`
  : error instanceof ApiError && error.status === 409 ? 'Someone else changed this project meanwhile. Their changes are shown now, except where you changed the same thing: save again to keep yours.'
  : error instanceof ApiError && error.status === 403 ? 'You can look at projects in this space, but not change them.'
  : error instanceof Error && error.message ? error.message : `The project wasn’t ${doing}.`;

/** The project's emoji on its colour, or its initial. */
function ProjectBadge({ project, size = 40 }: { project: Pick<Project, 'name' | 'emoji' | 'color'>; size?: number }) {
  return <span aria-hidden className="grid shrink-0 place-items-center rounded-lg font-medium text-white"
    style={{ width: size, height: size, fontSize: size * 0.5, background: project.color ?? '#3f7d4e' }}>
    {project.emoji ?? project.name.trim().charAt(0).toUpperCase()}
  </span>;
}

export function StatusChip({ status }: { status: ProjectStatus }) {
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', STATUS_STYLE[status])}>{STATUS_NAMES[status]}</span>;
}

/**
 * A project as this device last read it, after a conflict sent it to read again; null when the
 * space on screen is no longer the one the save was sent from.
 */
async function readAgain(origin: WriteOrigin, id: string): Promise<Project | null> {
  if (!stillShown(origin)) return null;
  await refreshShopping().catch(() => {});
  if (!stillShown(origin)) return null;
  return savedSchedules().spaces.get(origin.key)?.projects?.find(p => p.id === id) ?? null;
}

const progressOf = (p: Project) => (p.openTasks + p.doneTasks === 0 ? null : Math.round((p.doneTasks / (p.openTasks + p.doneTasks)) * 100));

export function ProjectsView({ onOpenFolder }: { onOpenFolder?: (folderId: string) => Promise<void> }) {
  const saved = useSchedule();
  const here = saved.spaces.get(spaceKey());
  const projects = useMemo(() => (here?.projects ? sortProjects(here.projects) : null), [here?.projects]);
  const canWrite = (here?.canWrite ?? false) && !here?.unread;
  const [openId, setOpenId] = useState<string | null>(null);
  // The project being edited, by id: the dialog follows what is saved of it, so a save after a conflict names the new revision.
  const [dialog, setDialog] = useState<'new' | string | null>(null);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const reads = useRef(0);
  const again = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(again.current), []);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    clearTimeout(again.current);
    try {
      const outcome = await refreshShopping();
      if (read !== reads.current) return;
      // Saves kept landing while it was read, so nothing was kept: what is said stays, and it is asked again.
      if (outcome === 'stale') { again.current = setTimeout(() => void reload(), READ_AGAIN_MS); return; }
      setFailed(false); setOffline(false);
    } catch (e) {
      if (read !== reads.current) return;
      setFailed(true); setOffline(unreachable(e));
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useRevalidation(reload, offline);
  // A task ticked or moved on a project's page changes the counts on its card.
  useSettled('schedule', (_patch, outcome) => { if (outcome.ok) void reload(); });

  const open = openId ? projects?.find(p => p.id === openId) ?? null : null;
  // A project removed elsewhere takes its page with it.
  useEffect(() => { if (openId && projects && !open) setOpenId(null); }, [openId, projects, open]);

  const note = offline ? <SavedCopyNote onRetry={() => void reload()}>
    {projects ? 'Showing the projects saved on this device. Changes can’t be saved until the server answers.' : 'No projects are saved on this device yet.'}
  </SavedCopyNote> : failed ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">The projects couldn’t be read.</p> : null;

  const editing = dialog && dialog !== 'new' ? projects?.find(p => p.id === dialog) ?? null : null;
  const dialogs = dialog === 'new' || editing ? <ProjectDialog project={editing} offline={offline}
    onClose={() => setDialog(null)}
    onSaved={project => { setDialog(null); setOpenId(project.id); }}
    onDeleted={() => { setDialog(null); setOpenId(null); }} /> : null;

  if (open) {
    return <section aria-label={open.name} className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
      <ProjectPage project={open} canWrite={canWrite && !offline} offline={offline} onBack={() => { if (confirmDiscardDrafts()) setOpenId(null); }} onEdit={() => setDialog(open.id)} onOpenFolder={onOpenFolder} />
      {note}
      {dialogs}
    </section>;
  }

  return <section aria-label="Projects" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
    <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
      <Icon name="projects" size={18} />
      <h2 className="min-w-0 flex-1 truncate font-medium">Projects</h2>
      {canWrite ? <Button size="sm" onClick={() => setDialog('new')} disabled={offline}><Icon name="plus" size={15} /> New project</Button> : null}
    </div>
    {note}
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      {projects === null ? (offline || failed ? null : <p className="text-sm text-muted-foreground">Loading projects…</p>)
        : projects.length === 0 ? <div className="grid place-items-center gap-2 px-4 py-12 text-center">
          <Icon name="projects" size={28} className="text-muted-foreground" />
          <p className="font-medium">No projects yet</p>
          <p className="max-w-sm text-sm text-muted-foreground">A project gathers what it takes to get something done — building a deck, a new cupboard in the laundry room:
            its tasks, what to buy and where, photos and quotes in its own folder, and when it should be finished.</p>
          {canWrite && !offline ? <Button size="sm" className="mt-2" onClick={() => setDialog('new')}><Icon name="plus" size={15} /> New project</Button> : null}
        </div>
        : <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {projects.map(project => {
            const progress = progressOf(project);
            return <li key={project.id}>
              <button type="button" onClick={() => setOpenId(project.id)} aria-label={`Open ${project.name}`}
                className="flex h-full w-full flex-col gap-3 rounded-lg border bg-background p-4 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
                <div className="flex items-start gap-3">
                  <ProjectBadge project={project} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{project.name}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <StatusChip status={project.status} />
                      {project.targetDate ? <span>Target {formatDay(project.targetDate)}</span> : null}
                    </div>
                  </div>
                </div>
                {project.description ? <p className="line-clamp-2 text-sm text-muted-foreground">{project.description}</p> : null}
                <div className="mt-auto space-y-1.5 text-xs text-muted-foreground">
                  {progress !== null ? <Progress value={progress} aria-label={`${progress}% of tasks done`} className="h-1.5" /> : null}
                  <div className="flex flex-wrap gap-x-3">
                    <span>{project.openTasks + project.doneTasks === 0 ? 'No tasks yet' : `${project.doneTasks} of ${project.openTasks + project.doneTasks} tasks done`}</span>
                    {project.toBuy ? <span><Icon name="shopping-cart" size={12} className="inline align-[-2px]" /> {project.toBuy} to buy</span> : null}
                  </div>
                </div>
              </button>
            </li>;
          })}
        </ul>}
    </div>
    {dialogs}
  </section>;
}

type Tab = 'tasks' | 'buy' | 'research' | 'timeline';

function ProjectPage({ project, canWrite, offline, onBack, onEdit, onOpenFolder }: {
  project: Project; canWrite: boolean; offline: boolean; onBack: () => void; onEdit: () => void; onOpenFolder?: (folderId: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>('tasks');
  const tasksMode = useMemo(() => ({ id: project.id, listId: project.listId ?? '', mode: 'tasks' as const }), [project.id, project.listId]);
  const buyMode = useMemo(() => ({ id: project.id, listId: project.listId ?? '', mode: 'buy' as const }), [project.id, project.listId]);
  const dates = project.startDate || project.targetDate
    ? `${project.startDate ? formatDay(project.startDate) : 'No start'} → ${project.targetDate ? formatDay(project.targetDate) : 'no target'}` : null;
  // Leaving a tab unmounts it, unsaved notes and all.
  return <Tabs value={tab} onValueChange={value => { if (confirmDiscardDrafts()) setTab(value as Tab); }} className="flex min-h-0 flex-1 flex-col gap-0">
    <div className="space-y-3 border-b px-4 py-3">
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} aria-label="All projects" className="-ml-2"><Icon name="chevron-left" size={16} /> Projects</Button>
        <span className="flex-1" />
        {canWrite ? <Button size="sm" variant="outline" onClick={onEdit}>Edit</Button> : null}
      </div>
      <div className="flex items-start gap-3">
        <ProjectBadge project={project} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-medium">{project.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <StatusChip status={project.status} />
            {dates ? <span>{dates}</span> : null}
          </div>
          {project.description ? <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground">{project.description}</p> : null}
        </div>
      </div>
      <TabsList className="w-full sm:w-auto">
        <TabsTrigger value="tasks">Tasks</TabsTrigger>
        {project.listId ? <TabsTrigger value="buy">To buy{project.toBuy ? ` (${project.toBuy})` : ''}</TabsTrigger> : null}
        <TabsTrigger value="research">Research</TabsTrigger>
        <TabsTrigger value="timeline">Timeline</TabsTrigger>
      </TabsList>
    </div>
    <TabsContent value="tasks" className="flex min-h-0 flex-1 flex-col"><TasksView key={`${project.id}:tasks`} project={tasksMode} /></TabsContent>
    {project.listId ? <TabsContent value="buy" className="flex min-h-0 flex-1 flex-col"><TasksView key={`${project.id}:buy`} project={buyMode} /></TabsContent> : null}
    <TabsContent value="research" className="min-h-0 flex-1 overflow-y-auto">
      <Research key={project.id} project={project} canWrite={canWrite} offline={offline} onOpenFolder={onOpenFolder} />
    </TabsContent>
    <TabsContent value="timeline" className="min-h-0 flex-1 overflow-y-auto"><ProjectTimeline project={project} /></TabsContent>
  </Tabs>;
}

const LINK = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;
/** The web addresses written in a project's notes, each once. */
export const linksIn = (notes: string): string[] => [...new Set(notes.match(LINK) ?? [])];

/** Notes, links, and the project's folder of photos, quotes and PDFs. */
function Research({ project, canWrite, offline, onOpenFolder }: {
  project: Project; canWrite: boolean; offline: boolean; onOpenFolder?: (folderId: string) => Promise<void>;
}) {
  const [notes, setNotes] = useState(project.notes);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<SubtreeFile[] | null>(null);
  // Where the listing goes on, when the folder holds more than one page.
  const [more, setMore] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  // An upload that failed stays said when the listing is read again.
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(0);
  const pick = useRef<HTMLInputElement>(null);
  // The version these notes were written from: a save names its revision, so another reader's
  // change is never saved over unseen. It moves on with the project while the notes are untouched,
  // and after a conflict once their version has been read.
  const base = useRef({ revision: project.revision, notes: project.notes });
  const written = useRef(notes);
  written.current = notes;
  const dirty = notes !== base.current.notes;
  useUnsavedDraft(dirty);
  useEffect(() => {
    if (written.current !== base.current.notes) return;
    setNotes(project.notes);
    base.current = { revision: project.revision, notes: project.notes };
  }, [project.revision, project.notes]);

  const loadFiles = useCallback(async (after: string | null = null) => {
    if (!project.folderId) return;
    try {
      const page = await listSubtreeFilesPage(project.folderId, after);
      setFiles(current => (after ? [...(current ?? []), ...page.entries] : page.entries));
      setMore(page.next ?? null);
      setFilesError(null);
    } catch (e) {
      setFilesError(unreachable(e) ? 'The folder’s files can’t be listed without a connection.' : 'The folder’s files couldn’t be listed.');
    }
  }, [project.folderId]);
  useEffect(() => { void loadFiles(); }, [loadFiles]);

  const save = async () => {
    setSaving(true); setError(null);
    // The space the notes are saved to: its copy keeps the answer, whatever is on screen by then.
    const origin = writeOrigin();
    try {
      const next = await updateProject(project.id, base.current.revision, { notes }, currentSite());
      base.current = { revision: next.revision, notes: next.notes };
      projectChanged(origin, next);
    } catch (e) {
      setError(errorText(e, 'saved'));
      // Their version is read, and the next save is made over it: Undo shows theirs.
      if (e instanceof ApiError && e.status === 409) {
        const theirs = await readAgain(origin, project.id);
        if (theirs) base.current = { revision: theirs.revision, notes: theirs.notes };
      }
    } finally {
      setSaving(false);
    }
  };

  const upload = async (picked: FileList | null) => {
    if (!picked?.length || !project.folderId) return;
    // Every file goes to the folder in the space it was picked in, if the space on screen changes meanwhile too.
    const site = currentSite(), folderId = project.folderId;
    const all = [...picked];
    setUploading(n => n + all.length); setUploadError(null);
    const failed: string[] = [];
    for (const file of all) {
      try { await uploadFile(folderId, file, site); }
      catch { failed.push(`“${file.name}”`); setUploadError(`${failed.join(', ')} couldn’t be uploaded.`); }
      finally { setUploading(n => n - 1); }
    }
    if (currentSite() === site) void loadFiles();
  };

  const links = linksIn(notes);
  return <div className="grid gap-6 p-4 lg:grid-cols-2">
    <section aria-label="Notes" className="space-y-2">
      <h3 className="text-sm font-medium">Notes</h3>
      <textarea aria-label="Project notes" value={notes} onChange={e => setNotes(e.currentTarget.value)} disabled={!canWrite} maxLength={50_000}
        placeholder={canWrite ? 'Measurements, ideas, who to call, links to products…' : 'No notes yet.'}
        className={cn(FIELD, 'block h-auto min-h-48 w-full resize-y py-2')} />
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {canWrite ? <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => void save()} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save notes'}</Button>
        {dirty ? <Button size="sm" variant="ghost" disabled={saving}
          onClick={() => { base.current = { revision: project.revision, notes: project.notes }; setNotes(project.notes); setError(null); }}>Undo changes</Button> : null}
      </div> : null}
      {links.length ? <div className="space-y-1 pt-2">
        <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Links</h4>
        <ul className="space-y-1 text-sm">{links.map(link => <li key={link} className="truncate">
          <a href={link} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">
            <Icon name="external-link" size={13} />{link.replace(/^https?:\/\//, '')}</a></li>)}</ul>
      </div> : null}
    </section>
    <section aria-label="Files" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 text-sm font-medium">Photos, quotes and documents</h3>
        {project.folderId && onOpenFolder ? <Button size="sm" variant="outline" onClick={() => { setFilesError(null); onOpenFolder(project.folderId!).catch(() => setFilesError('The project’s folder couldn’t be opened. It may have been moved to the trash.')); }}><Icon name="folder" size={15} /> Open in Drive</Button> : null}
        {project.folderId && canWrite ? <>
          <Button size="sm" onClick={() => pick.current?.click()} disabled={offline || uploading > 0}><Icon name="upload" size={15} /> {uploading ? 'Uploading…' : 'Upload'}</Button>
          <input ref={pick} type="file" multiple hidden aria-label="Upload to the project folder" onChange={e => { void upload(e.currentTarget.files); e.currentTarget.value = ''; }} />
        </> : null}
      </div>
      {uploadError ? <p role="alert" className="text-sm text-destructive">{uploadError}</p> : null}
      {!project.folderId ? <p className="text-sm text-muted-foreground">This space keeps its files elsewhere, so the project has no folder of its own here.</p>
        : filesError ? <p role="status" className="text-sm text-muted-foreground">{filesError}</p>
        : files === null ? <p className="text-sm text-muted-foreground">Loading files…</p>
        : files.length === 0 ? <p className="text-sm text-muted-foreground">Nothing here yet. Photos of the spot, quotes and product sheets all go in the project’s folder, “{PROJECT_FOLDER_HINT}{project.name}”.</p>
        : <ul className="divide-y rounded-md border text-sm">{files.map(file => <li key={file.id} className="flex items-center gap-2 px-3 py-2">
          <Icon name="file-text" size={15} className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{file.pinned_name ?? file.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{formatDay(file.updated_at.slice(0, 10))}</span>
        </li>)}</ul>}
      {files && more ? <Button size="sm" variant="ghost" onClick={() => void loadFiles(more)}>Show more files</Button> : null}
    </section>
  </div>;
}
const PROJECT_FOLDER_HINT = 'Projects/';

/** Dated tasks and milestones on one line from start to target, and the same in order below. */
function ProjectTimeline({ project }: { project: Project }) {
  const saved = useSchedule();
  const patches = usePatches<SchedulePatch>('schedule');
  const here = saved.spaces.get(spaceKey());
  useEffect(() => { void refreshTasks('all', undefined, project.id).catch(() => {}); }, [project.id]);
  const tasks = useMemo(() => patchTasks(here?.onProject[project.id] ?? [], patches)
    .filter(t => t.projectId === project.id && toDo(t, here?.lists ?? [])), [here, patches, project.id]);
  const line = useMemo(() => timelineOf(project, tasks), [project, tasks]);
  const pct = (at: number) => `${(at * 100).toFixed(2)}%`;
  return <div className="space-y-6 p-4">
    <div aria-label="Timeline" role="img" className="relative mx-2 mt-8 mb-10 h-1.5 rounded-full bg-muted">
      <span className="absolute -top-6 left-0 text-xs text-muted-foreground">{line.fromSet ? 'Start' : 'From'} {formatDay(line.from)}</span>
      <span className="absolute -top-6 right-0 text-xs text-muted-foreground">{line.toSet ? 'Target' : 'To'} {formatDay(line.to)}</span>
      {line.today !== null ? <span className="absolute -top-2 h-5.5 w-px bg-primary" style={{ left: pct(line.today) }}>
        <span className="absolute top-6 -translate-x-1/2 text-[11px] font-medium text-primary">Today</span></span> : null}
      {line.marks.map(mark => <span key={mark.task.id} title={`${mark.task.title} · ${formatDay(mark.date)}`}
        className={cn('absolute top-1/2 -translate-x-1/2 -translate-y-1/2', mark.milestone ? 'size-3.5 rotate-45 rounded-[2px]' : 'size-2.5 rounded-full',
          mark.done ? 'bg-emerald-600' : mark.milestone ? 'bg-amber-500' : 'bg-foreground/70')} style={{ left: pct(mark.at) }} />)}
    </div>
    {line.marks.length === 0 && line.undated.length === 0
      ? <p className="text-sm text-muted-foreground">Give tasks a due date, or mark one as a milestone, and they show up here between the start and the target.</p>
      : <ol className="space-y-1 text-sm">
        {line.marks.map(mark => <li key={mark.task.id} className="flex items-center gap-3">
          <span className="w-24 shrink-0 text-xs text-muted-foreground">{formatDay(mark.date)}</span>
          {mark.milestone ? <Icon name="diamond" size={14} className="shrink-0 text-amber-500" /> : <span className="size-3.5 shrink-0" />}
          <span className={cn('min-w-0 flex-1 truncate', mark.done && 'text-muted-foreground line-through', mark.milestone && 'font-medium')}>{mark.task.title}</span>
          {!mark.done && mark.date < today() ? <span className="text-xs text-destructive">Overdue</span> : null}
        </li>)}
        {line.undated.map(task => <li key={task.id} className="flex items-center gap-3">
          <span className="w-24 shrink-0 text-xs text-muted-foreground">No date</span>
          <Icon name="diamond" size={14} className="shrink-0 text-amber-500" />
          <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
        </li>)}
      </ol>}
  </div>;
}

/** What the dialog's fields hold, as typed. */
interface Draft { name: string; description: string; status: ProjectStatus; startDate: string; targetDate: string; emoji: string; color: string }
const draftOf = (p: Project | null): Draft => ({
  name: p?.name ?? '', description: p?.description ?? '', status: p?.status ?? 'planned', startDate: p?.startDate ?? '',
  targetDate: p?.targetDate ?? '', emoji: p?.emoji ?? '', color: p?.color ?? COLORS[0]!,
});
const inputOf = (d: Draft): NewProject => ({
  name: d.name.trim(), description: d.description, status: d.status, startDate: d.startDate || null, targetDate: d.targetDate || null,
  emoji: d.emoji.trim() || null, color: d.color,
});

/** New project, or one changed; removing it is here too, with what happens to what it holds. */
function ProjectDialog({ project, offline, onClose, onSaved, onDeleted }: {
  project: Project | null; offline: boolean; onClose: () => void; onSaved: (project: Project) => void; onDeleted: () => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(project));
  const field = <K extends keyof Draft>(key: K) => (value: Draft[K]) => setDraft(d => ({ ...d, [key]: value }));
  const { name, description, status, startDate, targetDate, emoji, color } = draft;
  const [setName, setDescription, setStatus, setStart, setTarget, setEmoji, setColor] =
    [field('name'), field('description'), field('status'), field('startDate'), field('targetDate'), field('emoji'), field('color')];
  // The version the draft was written from. A save names its revision and sends only what was
  // changed, so another reader's change is never saved over unseen; after a conflict their version
  // is read, taken into every field left as it was, and the next save is made over it.
  const origin = useRef(project);
  const reconcile = (theirs: Project) => {
    const was = draftOf(origin.current), now = draftOf(theirs);
    setDraft(d => Object.fromEntries((Object.keys(d) as (keyof Draft)[]).map(key => [key, d[key] === was[key] ? now[key] : d[key]])) as unknown as Draft);
    origin.current = theirs;
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const save = async () => {
    if (!name.trim()) { setError('Give the project a name.'); return; }
    const dates = projectDatesProblem(startDate || null, targetDate || null);
    if (dates) { setError('The target date can’t be before the start.'); return; }
    const input = inputOf(draft);
    const from = origin.current;
    const was = from ? inputOf(draftOf(from)) : null;
    const changed = was ? Object.fromEntries((Object.keys(input) as (keyof NewProject)[]).filter(key => input[key] !== was[key]).map(key => [key, input[key]])) : input;
    if (from && Object.keys(changed).length === 0) { onSaved(from); return; }
    setBusy(true); setError(null);
    // The space it is saved to: its copy keeps the answer, whatever is on screen by then.
    const sentFrom = writeOrigin(), site = currentSite();
    try {
      const saved = from ? await updateProject(from.id, from.revision, changed, site) : await createProject(input, site);
      projectChanged(sentFrom, saved);
      if (!stillShown(sentFrom)) return;
      // A new project brings its own list: the lists and pickers read it too.
      void refreshShopping().catch(() => {});
      onSaved(saved);
    } catch (e) {
      setError(errorText(e, project ? 'saved' : 'made'));
      if (e instanceof ApiError && e.status === 409 && from) {
        const theirs = await readAgain(sentFrom, from.id);
        if (theirs) reconcile(theirs);
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!project) return;
    setBusy(true); setError(null);
    const sentFrom = writeOrigin(), site = currentSite();
    try {
      await deleteProject(project.id, site);
      projectRemoved(sentFrom, project.id);
      if (!stillShown(sentFrom)) return;
      void refreshShopping().catch(() => {});
      onDeleted();
    } catch (e) {
      setError(errorText(e, 'deleted'));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{confirming ? `Delete “${project?.name}”?` : project ? 'Edit project' : 'New project'}</DialogTitle>
        <DialogDescription>{confirming ? 'Nothing it holds is lost.' : project ? 'Everyone in this space sees the project.' : 'It gets a folder in the drive and its own list of things to buy.'}</DialogDescription>
      </DialogHeader>
      {confirming ? <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Its tasks stay where they are, without a project.</li>
        <li>Its things to buy stay, as a shopping list of the space’s own. An empty list goes with it.</li>
        <li>Its folder, and every file in it, stays in the drive.</li>
      </ul>
      : <form id="project-form" noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-3">
        <label className="block space-y-1 text-sm"><span className="font-medium">Name</span>
          <Input autoFocus value={name} onChange={e => setName(e.currentTarget.value)} maxLength={100} placeholder="Build the deck" /></label>
        <label className="block space-y-1 text-sm"><span className="font-medium">Description</span>
          <textarea value={description} onChange={e => setDescription(e.currentTarget.value)} maxLength={2_000} rows={2}
            className={cn(FIELD, 'block h-auto w-full resize-y py-2')} /></label>
        <label className="block space-y-1 text-sm"><span className="font-medium">Status</span>
          <select aria-label="Status" value={status} onChange={e => setStatus(e.currentTarget.value as ProjectStatus)} className={cn(FIELD, 'block w-full')}>
            {PROJECT_STATUSES.map(s => <option key={s} value={s}>{STATUS_NAMES[s]}</option>)}
          </select></label>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <label className="block space-y-1"><span className="font-medium">Start</span>
            <Input type="date" value={startDate} onChange={e => setStart(e.currentTarget.value)} /></label>
          <label className="block space-y-1"><span className="font-medium">Target</span>
            <Input type="date" value={targetDate} min={startDate || undefined} onChange={e => setTarget(e.currentTarget.value)} /></label>
        </div>
        <div className="space-y-1 text-sm">
          <span className="font-medium">Look</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Input aria-label="Emoji" value={emoji} onChange={e => setEmoji(e.currentTarget.value)} maxLength={16} className="w-14 text-center" placeholder="🏡" />
            {EMOJIS.map(e => <button key={e} type="button" aria-label={`Emoji ${e}`} aria-pressed={emoji === e} onClick={() => setEmoji(e)}
              className={cn('grid size-8 place-items-center rounded-md text-base hover:bg-accent', emoji === e && 'bg-accent ring-1 ring-ring')}>{e}</button>)}
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {COLORS.map(c => <button key={c} type="button" aria-label={`Colour ${c}`} aria-pressed={color === c} onClick={() => setColor(c)}
              className={cn('size-7 rounded-full ring-offset-2 ring-offset-background', color === c && 'ring-2 ring-ring')} style={{ background: c }} />)}
          </div>
        </div>
      </form>}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <DialogFooter className="gap-2 sm:justify-between">
        {confirming ? <>
          <Button variant="outline" onClick={() => setConfirming(false)} disabled={busy}>Keep it</Button>
          <Button variant="destructive" onClick={() => void remove()} disabled={busy || offline}>{busy ? 'Deleting…' : 'Delete project'}</Button>
        </> : <>
          {project ? <Button variant="ghost" className="text-destructive" onClick={() => { setError(null); setConfirming(true); }} disabled={busy}>Delete…</Button> : <span />}
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" form="project-form" disabled={busy || offline}>{busy ? 'Saving…' : project ? 'Save' : 'Create project'}</Button>
          </div>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
