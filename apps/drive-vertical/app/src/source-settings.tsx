import { useEffect, useRef, useState } from 'react';
import { Button, Icon, Input } from '@canopy/ui';
import { currentSite, disconnectSource, getSourceStatus, setSourceBackup, syncSource, type SourceSignIn, type SourceStatus } from './api';
import { folderList } from './folder-list';
import { FIRST_SYNC_POLL_MS, signInNote, sourceLabel, sourceSyncNote, syncOutcomeNote, when } from './source-notes';
export * from './folder-list';
export { fullReadSummary, sourceLabel, sourceSyncNote, syncOutcomeNote } from './source-notes';

/** What an S3 space's backup folders mean, in a sentence. */
export function backupSummary(backup: string[] | null | undefined): string {
  if (backup == null) return 'Everything in the bucket is copied into Canopy’s storage: this space was connected before backup folders existed. Name folders to copy only those.';
  if (!backup.length) return 'Nothing is copied into Canopy’s storage: every file stays on your S3 storage.';
  if (backup.includes('')) return 'Everything in the bucket is copied into Canopy’s storage.';
  return `Only the files in ${backup.length === 1 ? 'this folder are' : 'these folders are'} copied into Canopy’s storage. Everything else stays on your S3 storage.`;
}

/**
 * An S3 space's backup folders: each change binds the source again at once, and the next sync
 * copies what a newly backed-up folder holds. A folder taken off the list keeps the copies that
 * still match the bucket.
 */
export function BackupFolders({ backup, disabled, onSaved }: { backup: string[] | null | undefined; disabled: boolean; onSaved: () => Promise<void> }) {
  const [adding, setAdding] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const list = backup ?? [];
  const save = async (next: string[]) => {
    setBusy(true); setError(null);
    // Locked until the refreshed list is shown: a second change built on the old one would undo the first.
    try { await setSourceBackup(next); setAdding(''); await onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message || 'Could not save the backup folders.' : String(e)); }
    finally { setBusy(false); }
  };
  const add = () => {
    const more = folderList(adding).map(folder => folder.split('/').map(part => part.trim()).filter(Boolean).join('/'));
    if (more.length) void save([...new Set([...list, ...more])]);
  };
  const locked = disabled || busy;
  return <div role="group" aria-labelledby="settings-backup" className="space-y-2 rounded-lg border px-3 py-2.5">
    <p id="settings-backup" className="text-sm font-medium">Backup to Canopy</p>
    <p className="text-xs text-muted-foreground">{backupSummary(backup)}</p>
    {list.length ? <ul className="space-y-1">{list.map(folder =>
      <li key={folder} className="flex items-center gap-2 text-sm"><Icon name="folder" size={16} className="text-muted-foreground"/>
        <span className="min-w-0 flex-1 truncate">{folder || 'The whole space'}</span>
        <Button type="button" variant="ghost" size="sm" disabled={locked} aria-label={`Stop backing up ${folder || 'the whole space'}`} onClick={() => void save(list.filter(other => other !== folder))}>Remove</Button>
      </li>)}</ul> : null}
    <div className="flex gap-2">
      <Input aria-label="Folder to back up" placeholder="Papers, or / for everything" value={adding} disabled={locked} autoComplete="off"
        onChange={event => setAdding(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); } }}/>
      <Button type="button" variant="outline" size="sm" disabled={locked || !folderList(adding).length} onClick={add}>{busy ? 'Saving…' : 'Back up'}</Button>
    </div>
    {backup === null ? <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void save([])}>Copy nothing</Button> : null}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </div>;
}

const message = (error: unknown) => error instanceof Error ? error.message || 'Could not reach the source.' : String(error);
/** The page where a space is connected: its settings in the new version. */
const connectHere = () => window.location.assign(`/v2/settings/spaces/${encodeURIComponent(currentSite() ?? '')}`);
/** In the space itself: files here are no longer kept up to date, and who can fix that. */
export function SourceSignInBanner({ signIn, provider, waiting, onSignIn }: { signIn: SourceSignIn; provider: string; waiting?: number; onSignIn?: () => void }) {
  return <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
    <p className="min-w-0 flex-1 basis-60">{signInNote(signIn, provider, waiting)}{onSignIn ? '' : ' Ask someone who manages this space to sign in again.'}</p>
    {onSignIn ? <Button type="button" size="sm" onClick={onSignIn}>Sign in again</Button> : null}
  </div>;
}

/**
 * Where this space's files come from (#358): Canopy storage, or one a3doc folder the space
 * mirrors. Disconnecting takes effect at once, apart from the dialog's Save. Connecting is done in the
 * new version (`v2/connections`), and what it needs of a login is typed into the platform's own form.
 */
export function SourceSettings({ disabled, onChanged, startSignIn = false }: { disabled: boolean; onChanged: () => void; startSignIn?: boolean }) {
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [synced, setSynced] = useState<{ failed: boolean; text: string } | null>(null), [syncing, setSyncing] = useState(false);
  const alive = useRef(true);
  const load = () => getSourceStatus().then(next => { if (alive.current) setStatus(next); }).catch(e => { if (alive.current) setError(message(e)); });
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, []);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await work(); if (alive.current) { await load(); onChanged(); } }
    catch (e) { if (alive.current) setError(message(e)); }
    finally { if (alive.current) setBusy(false); }
  };
  const source = status?.source, binding = status?.binding, report = status?.report, signIn = status?.signIn;
  const note = status ? sourceSyncNote(status) : null;
  // Connecting starts the first sync in the background: follow it here until it has finished once.
  const firstSync = !!source && !binding?.lastSyncedAt && !binding?.lastError;
  useEffect(() => {
    if (!firstSync) return;
    const timer = setInterval(() => void load(), FIRST_SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [firstSync]);
  const syncNow = async () => {
    setSyncing(true); setError(null); setSynced(null);
    try { const outcome = await syncSource(); if (alive.current) { setSynced(syncOutcomeNote(outcome, sourceLabel(source?.provider))); await load(); onChanged(); } }
    catch (e) { if (alive.current) setError(message(e)); }
    finally { if (alive.current) setSyncing(false); }
  };
  const locked = disabled || busy || syncing;
  const qonto = source?.provider === 'canopy.qonto', s3 = source?.provider === 'canopy.s3';
  // A link to this space's source: start at the section.
  const section = useRef<HTMLElement>(null), atSource = startSignIn && !!status;
  useEffect(() => {
    if (!atSource) return;
    section.current?.scrollIntoView?.({ block: 'start' });
    section.current?.focus({ preventScroll: true });
  }, [atSource]);
  const alert = error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;
  return <section ref={section} tabIndex={-1} aria-labelledby="settings-source" className="space-y-2 outline-none"><h3 id="settings-source" className="text-xs font-medium text-muted-foreground">Source</h3>
    {alert}
    {!status ? <p role="status" className="text-sm text-muted-foreground">Loading source…</p> : source ? (
      <div className="space-y-2 rounded-lg border px-3 py-2.5">
        <div className="flex items-start gap-3"><Icon name="link" size={18} className="mt-0.5 text-muted-foreground"/>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{sourceLabel(source.provider)} · {source.account}</p>
            {source.user ? <p className="truncate text-xs text-muted-foreground">Signs in as {source.user}.</p> : qonto || s3 ? null : <p className="text-xs text-muted-foreground">Sign in again to show which a3doc user it signs in as.</p>}
            <p className="truncate text-xs text-muted-foreground">{qonto ? 'Mirrors this Qonto account. Nothing here goes back to Qonto.' : s3 ? <>Mirrors {source.folder ? `the folder ${source.folder}` : 'the whole bucket'}. Uploads go on to the bucket.</> : <>Mirrors {source.folder ? `the folder ${source.folder}` : 'every folder'}. {source.canUpload ? 'Uploads go on to a3doc.' : 'This a3doc user can only read, so nothing can be uploaded here.'}</>}</p>
            <p className="text-xs text-muted-foreground">{binding?.lastSyncedAt ? `Last synced ${when(binding.lastSyncedAt)}.` : 'First sync under way.'}</p>
            {note && !signIn && (note.failed || report) ? <p className={`text-xs ${note.failed ? 'text-destructive' : 'text-muted-foreground'}`}>{note.text}</p> : null}
            {synced ? <p role="status" className={`text-xs ${synced.failed ? 'text-destructive' : 'text-muted-foreground'}`}>{synced.text}</p> : null}
          </div>
        </div>
        {signIn ? <SourceSignInBanner signIn={signIn} provider={source.provider} waiting={status?.waiting} onSignIn={connectHere}/> : null}
        <p className="text-xs text-muted-foreground">Folders and documents here follow {sourceLabel(source.provider)}, so they can't be renamed, moved or deleted in Canopy. Disconnecting keeps every file, and the space becomes an ordinary one.</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" disabled={locked || !!signIn} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : 'Sync now'}</Button>
          {signIn ? null : <Button type="button" variant="outline" size="sm" disabled={locked} onClick={connectHere}>Change or sign in again</Button>}
          <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void run(disconnectSource)}>{busy ? 'Disconnecting…' : 'Disconnect'}</Button>
        </div>
      </div>
    ) : (
      <div className="flex items-center gap-3 rounded-lg border px-3 py-2.5"><Icon name="cloud" size={18} className="text-muted-foreground"/>
        <div className="flex-1"><p className="text-sm font-medium">Canopy storage</p><p className="text-xs text-muted-foreground">Files stay in this install’s storage.</p></div>
        <Button type="button" variant="outline" size="sm" disabled={locked} onClick={connectHere}>Connect a source</Button>
      </div>
    )}
    {source && s3 ? <BackupFolders backup={status?.backup} disabled={locked} onSaved={async () => { await load(); onChanged(); }}/> : null}
  </section>;
}
