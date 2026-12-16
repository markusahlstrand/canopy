import { useEffect, useRef, useState } from 'react';
import { Button, Icon, Input } from '@canopy/ui';
import { connectSource, disconnectSource, getSourceStatus, isSourceMfa, setSourceBackup, syncSource, type QontoLogin, type S3Login, type SourceLogin, type SourceSignIn, type SourceStatus, type SourceSyncOutcome, type SourceSyncReport } from './api';
import { useUnsavedDraft } from './drafts';

export const emptyLogin: SourceLogin = { companyCode: '', user: '', password: '', customerId: '', folder: '' };
const empty = emptyLogin;
/** Enough to try a connection: a3doc itself judges the rest. */
export const loginReady = (login: SourceLogin) => !!login.companyCode.trim() && !!login.user.trim() && !!login.password;
/** The login as the connect route takes it: an empty customer NIF means none. */
export const loginPayload = (login: SourceLogin): SourceLogin => ({ ...login, customerId: login.customerId?.trim() || undefined });

export const emptyQontoLogin: QontoLogin = { provider: 'canopy.qonto', login: '', secretKey: '' };
export const isQontoLogin = (login: LoginForm): login is QontoLogin => 'provider' in login && login.provider === 'canopy.qonto';
export const qontoLoginReady = (login: QontoLogin) => !!login.login.trim() && !!login.secretKey.trim();

/** The S3 form as typed: the backup folders are one comma-separated line until they are sent. */
export type S3LoginForm = Omit<S3Login, 'backup' | 'region' | 'endpoint'> & { region: string; endpoint: string; backup: string };
export const emptyS3Login: S3LoginForm = { provider: 'canopy.s3', endpoint: '', bucket: '', accessKeyId: '', secretAccessKey: '', region: '', folder: '', backup: '' };
export const isS3Login = (login: LoginForm): login is S3LoginForm => 'provider' in login && login.provider === 'canopy.s3';
const httpAddress = /^https?:\/\/[^/\s?#]+(\/[^\s?#]*)?$/i;
/** Enough to try a connection: the bucket itself judges the key. A blank endpoint means AWS. */
export const s3LoginReady = (login: S3LoginForm) => !!login.bucket.trim() && !!login.accessKeyId.trim() && !!login.secretAccessKey && (!login.endpoint.trim() || httpAddress.test(login.endpoint.trim()));
/**
 * `Papers, Photos/2026` → `['Papers', 'Photos/2026']`; `/` names the whole space. A comma inside a
 * name is written `\,` (and a backslash `\\`), so {@link formatFolderList} reads back losslessly.
 */
export function folderList(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) { current += text[++i]; continue; }
    if (ch === ',') { out.push(current); current = ''; continue; }
    current += ch;
  }
  out.push(current);
  return out.map(folder => folder.trim()).filter(Boolean);
}
/** The inverse of {@link folderList}: `['Tax, Private']` → `Tax\, Private`. */
export const formatFolderList = (folders: string[]) => folders.map(folder => folder.replace(/[\\,]/g, char => `\\${char}`)).join(', ');
export const s3LoginPayload = (login: S3LoginForm): S3Login => ({
  provider: 'canopy.s3', bucket: login.bucket.trim(), accessKeyId: login.accessKeyId.trim(), secretAccessKey: login.secretAccessKey,
  ...(login.region.trim() ? { region: login.region.trim() } : {}), ...(login.endpoint.trim() ? { endpoint: login.endpoint.trim() } : {}),
  folder: login.folder, backup: folderList(login.backup),
});

/** Any source's login while it is typed. */
export type LoginForm = SourceLogin | QontoLogin | S3LoginForm;
export const loginFormReady = (login: LoginForm) => isQontoLogin(login) ? qontoLoginReady(login) : isS3Login(login) ? s3LoginReady(login) : loginReady(login);
export const loginFormPayload = (login: LoginForm): SourceLogin | QontoLogin | S3Login => isQontoLogin(login) ? login : isS3Login(login) ? s3LoginPayload(login) : loginPayload(login);
export const loginFormName = (login: LoginForm) => isQontoLogin(login) ? 'Qonto' : isS3Login(login) ? 'S3' : 'a3doc';
/** What a source is called to the person connecting it. */
export const sourceLabel = (provider: string | undefined) => provider === 'canopy.qonto' ? 'Qonto' : provider === 'canopy.s3' ? 'S3' : 'a3doc';

/** What a **Sync now** did, in a sentence. */
export function syncOutcomeNote(o: SourceSyncOutcome, label = 'a3doc'): { failed: boolean; text: string } {
  const more = o.pending ? ' More is left; it continues on the next sync.' : '';
  switch (o.outcome) {
    case 'landed': return { failed: false, text: `Synced: new or changed documents arrived.${more}` };
    case 'unchanged': return { failed: false, text: `Synced: nothing changed in ${label}.${more}` };
    case 'in-progress': return { failed: false, text: 'A sync is already running. Documents appear as it lands them.' };
    case 'failed': return { failed: true, text: `Sync failed: ${o.error ?? 'the platform gave no reason.'}` };
  }
}

/** How often the panel re-reads the status until the first sync has finished. */
const FIRST_SYNC_POLL_MS = 10_000;

/** The a3doc login fields, shared by space settings and the create dialog. */
export function SourceLoginFields({ value, disabled, onChange }: { value: SourceLogin; disabled: boolean; onChange: (next: SourceLogin) => void }) {
  const field = (key: keyof SourceLogin, label: string, extra: { type?: string; placeholder?: string } = {}) =>
    <label className="block space-y-1"><span className="text-xs text-muted-foreground">{label}</span>
      <Input type={extra.type} placeholder={extra.placeholder} value={value[key] ?? ''} disabled={disabled} autoComplete="off" onChange={event => onChange({ ...value, [key]: event.target.value })}/>
    </label>;
  return <>
    <p className="text-xs text-muted-foreground">The login your gestoría gave you for a3doc. The space then shows that folder’s documents and keeps them in sync.</p>
    {field('companyCode', 'Company code')}{field('user', 'User')}{field('password', 'Password', { type: 'password' })}
    {field('folder', 'a3doc folder', { placeholder: 'Leave empty for every folder' })}
    {field('customerId', 'Customer NIF/CIF for uploads (optional)')}
  </>;
}
/**
 * a3doc's MFA, between the two halves of its sign-in. a3doc ends on a page of its own that tells
 * the person to go back to the application, and the id Canopy needs is only in that page's address.
 * The link has no opener on purpose: with one, a3doc closes that page before its address can be copied.
 */
export function A3docMfaStep({ url, value, disabled, onChange }: { url: string; value: string; disabled: boolean; onChange: (address: string) => void }) {
  return <div className="space-y-3">
    <p className="text-sm">a3doc wants to confirm that this is you. Keep this page open and follow these steps:</p>
    <ol className="list-decimal space-y-2 pl-5 text-sm">
      <li><a href={url} target="_blank" rel="noopener noreferrer" className="font-medium underline">Open a3doc’s page</a> in a new tab.</li>
      <li>a3doc emails a code to the address it has for this user. Enter the code there.</li>
      <li>When a3doc says to go back to the application, copy the whole address from the top of the browser. It starts with <span className="break-all font-mono text-xs">https://a3doc.wolterskluwer.es/mfa/success</span></li>
      <li>Come back here, paste it below and choose Finish signing in.</li>
    </ol>
    <label className="block space-y-1"><span className="text-xs text-muted-foreground">Address of a3doc’s last page</span>
      <Input value={value} disabled={disabled} autoComplete="off" spellCheck={false} placeholder="https://a3doc.wolterskluwer.es/mfa/success?…" onChange={event => onChange(event.target.value)}/>
    </label>
  </div>;
}
/** The Qonto API key fields, shared by space settings and the create dialog. */
export function QontoLoginFields({ value, disabled, onChange }: { value: QontoLogin; disabled: boolean; onChange: (next: QontoLogin) => void }) {
  const field = (key: 'login' | 'secretKey', label: string, type?: string) =>
    <label className="block space-y-1"><span className="text-xs text-muted-foreground">{label}</span>
      <Input type={type} value={value[key]} disabled={disabled} autoComplete="off" onChange={event => onChange({ ...value, [key]: event.target.value })}/>
    </label>;
  return <>
    <p className="text-xs text-muted-foreground">Find both in Qonto under Integrations and Partnerships, API key. The space then holds your transactions, receipts, invoices and statements, and keeps them in sync.</p>
    {field('login', 'Login')}{field('secretKey', 'Secret key', 'password')}
  </>;
}
/** The S3 fields, shared by space settings and the create dialog. */
export function S3LoginFields({ value, disabled, onChange }: { value: S3LoginForm; disabled: boolean; onChange: (next: S3LoginForm) => void }) {
  const field = (key: Exclude<keyof S3LoginForm, 'provider'>, label: string, extra: { type?: string; placeholder?: string; hint?: string } = {}) =>
    <div className="space-y-1">
      <label className="block space-y-1"><span className="text-xs text-muted-foreground">{label}</span>
        <Input type={extra.type} placeholder={extra.placeholder} value={value[key]} disabled={disabled} autoComplete="off" aria-describedby={extra.hint ? `s3-${key}-hint` : undefined} onChange={event => onChange({ ...value, [key]: event.target.value })}/>
      </label>
      {extra.hint ? <p id={`s3-${key}-hint`} className="text-xs text-muted-foreground">{extra.hint}</p> : null}
    </div>;
  return <>
    <p className="text-xs text-muted-foreground">An S3-compatible bucket, such as the S3 service on a Synology NAS. The space lists everything in it, and copies into Canopy’s storage only the files in the backup folders you name. The rest stays on your storage. Canopy reaches the bucket over the internet, so the endpoint needs a public address and a valid certificate.</p>
    {field('endpoint', 'Endpoint', { placeholder: 'https://nas.example.com:8443 (blank for AWS)' })}
    {field('bucket', 'Bucket')}{field('accessKeyId', 'Access key ID')}{field('secretAccessKey', 'Secret access key', { type: 'password' })}
    {field('region', 'Region (optional)', { placeholder: 'us-east-1' })}
    {field('folder', 'Folder in the bucket (optional)', { placeholder: 'Leave empty for the whole bucket' })}
    {field('backup', 'Backup folders (optional)', { placeholder: 'Papers, Photos/2026', hint: 'Separate folders with commas (write \\, for a comma in a name). Leave this empty to copy nothing, or type / to copy everything.' })}
  </>;
}

/** The fields for whichever source `value` is a login to. */
export function LoginFormFields({ value, disabled, onChange }: { value: LoginForm; disabled: boolean; onChange: (next: LoginForm) => void }) {
  return isQontoLogin(value) ? <QontoLoginFields value={value} disabled={disabled} onChange={onChange}/>
    : isS3Login(value) ? <S3LoginFields value={value} disabled={disabled} onChange={onChange}/>
    : <SourceLoginFields value={value} disabled={disabled} onChange={onChange}/>;
}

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
const when = (iso: string) => new Date(iso).toLocaleString();
const documents = (count: number) => `${count} ${count === 1 ? 'document' : 'documents'}`;

/**
 * What a full read found, said so the numbers add up. `files` counts what the source holds HERE,
 * one file per placement: a3doc files one document in several folders (its categories), and each
 * placement is its own file, so a space usually holds more files than a3doc has documents. Files only
 * in Canopy (a flow's copies, uploads still on their way) are not in either number.
 */
export function fullReadSummary(report: Pick<SourceSyncReport, 'total' | 'read' | 'skipped' | 'files'>): string {
  const read = report.read === report.total ? `all ${documents(report.total)} read` : `${report.read} of ${documents(report.total)} read`;
  const landed = report.read - report.skipped;
  const files = `${report.files} ${report.files === 1 ? 'file' : 'files'} here`;
  // A likely reason, not a proven one: a held document can also outlive a read that missed it.
  if (report.files > landed) return `${read}, ${files}: a document can sit in more than one a3doc folder, and shows in each`;
  if (report.files === landed) return `${read}, one file here for each`;
  return `${read}, ${files}`;
}

/** Why a3doc wants a person, and what that means for the space. */
export function signInNote({ reason, since }: SourceSignIn, provider?: string, waiting = 0): string {
  const label = sourceLabel(provider);
  const why = reason === 'mfa' ? `${label} now asks for a code when this user signs in.`
    : reason === 'refused' ? `${label} refused the saved login.` : `The ${label} sign-in has ended.`;
  const held = waiting === 1 ? ' 1 file waits to be sent, and goes by itself after a sign-in.' : waiting ? ` ${waiting} files wait to be sent, and go by themselves after a sign-in.` : '';
  return `${why} Nothing has synced since ${when(since)}.${held}`;
}

/** In the space itself: files here are no longer kept up to date, and who can fix that. */
export function SourceSignInBanner({ signIn, provider, waiting, onSignIn }: { signIn: SourceSignIn; provider: string; waiting?: number; onSignIn?: () => void }) {
  return <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
    <p className="min-w-0 flex-1 basis-60">{signInNote(signIn, provider, waiting)}{onSignIn ? '' : ' Ask someone who manages this space to sign in again.'}</p>
    {onSignIn ? <Button type="button" size="sm" onClick={onSignIn}>Sign in again</Button> : null}
  </div>;
}

/**
 * Why a connected space holds what it holds, in the order worth reading: a failure, then what the
 * last full read found. Shared by space settings and the empty folder, where the question comes up.
 */
export function sourceSyncNote({ source, binding, report, signIn, waiting }: SourceStatus): { failed: boolean; text: string } | null {
  if (!source) return null;
  // First: every failure after it only repeats that nobody has signed in.
  if (signIn) return { failed: true, text: signInNote(signIn, source.provider, waiting) };
  if (binding?.lastError && (!binding.lastSyncedAt || binding.lastError.at > binding.lastSyncedAt)) return { failed: true, text: `Last sync failed ${when(binding.lastError.at)}: ${binding.lastError.message}` };
  if (binding && binding.status !== 'active') return { failed: true, text: `The ${sourceLabel(source.provider)} login needs attention (${binding.status}). Connect again with current details.` };
  if (!report) return { failed: false, text: binding?.lastSyncedAt ? `Last synced ${when(binding.lastSyncedAt)}.` : 'The first sync is under way. Folders and documents appear here as it lands them.' };
  if (report.total === 0) return { failed: true, text: `a3doc listed no documents in this folder for this login (checked ${when(report.at)}). Check the folder, and that this user can see it in a3doc.` };
  if (report.skipped > 0) {
    const ids = report.skippedContainers.length ? ` They name a3doc folder ${report.skippedContainers.join(', ')}.` : ' a3doc gave no folder for them.';
    return { failed: true, text: `${report.skipped} of ${documents(report.read)} read were skipped because a3doc files them outside this folder.${ids}` };
  }
  if (!report.complete) return { failed: false, text: `Syncing: read ${report.read} of ${documents(report.total)} so far.` };
  return { failed: false, text: `Last full read ${when(report.at)}: ${fullReadSummary(report)}.` };
}

/**
 * Where this space's files come from (#358): Canopy storage, or one a3doc folder the space
 * mirrors. Connecting and disconnecting take effect at once, apart from the dialog's Save.
 */
export function SourceSettings({ disabled, onChanged, onDraftChange, startSignIn = false }: { disabled: boolean; onChanged: () => void; onDraftChange?: (drafting: boolean) => void; startSignIn?: boolean }) {
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [form, setForm] = useState<LoginForm | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [synced, setSynced] = useState<{ failed: boolean; text: string } | null>(null), [syncing, setSyncing] = useState(false);
  /** Set while a3doc waits for the person to enter its code; the login stays in `form` to be sent again. */
  const [mfa, setMfa] = useState<{ url: string; attempt: string; address: string } | null>(null);
  const alive = useRef(true);
  /** A login being typed: only Connect sends it, so nothing around this form may discard it unasked. */
  const formStart = useRef<LoginForm | null>(null);
  const openForm = (start: LoginForm) => { formStart.current = start; setMfa(null); setForm(start); };
  const closeForm = () => { setForm(null); setMfa(null); };
  const drafting = !!form && JSON.stringify(form) !== JSON.stringify(formStart.current);
  useUnsavedDraft(drafting);
  useEffect(() => { onDraftChange?.(drafting); return () => onDraftChange?.(false); }, [drafting]);
  const load = () => getSourceStatus().then(next => { if (alive.current) setStatus(next); }).catch(e => { if (alive.current) setError(message(e)); });
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, []);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await work(); if (alive.current) { closeForm(); await load(); onChanged(); } }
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
  const formReady = !!form && loginFormReady(form);
  /** `address` finishes an MFA sign-in; without it, a3doc is asked from the start (and emails a new code). */
  const connect = async (address?: string) => {
    if (!form || locked || !formReady) return;
    setBusy(true); setError(null);
    try {
      const result = await connectSource({ ...loginFormPayload(form), ...(address && mfa ? { mfaAddress: address, attempt: mfa.attempt } : {}) });
      if (!alive.current) return;
      if (isSourceMfa(result)) { setMfa({ ...result.mfa, address: '' }); return; }
      closeForm(); setSynced(null); await load(); onChanged();
    } catch (e) { if (alive.current) setError(message(e)); }
    finally { if (alive.current) setBusy(false); }
  };
  const submit = () => { if (!mfa) void connect(); else if (mfa.address.trim()) void connect(mfa.address.trim()); };
  const qonto = source?.provider === 'canopy.qonto', s3 = source?.provider === 'canopy.s3';
  /** Connect again with what can be shown: never a secret, and an S3 endpoint is typed again. */
  const again = (): LoginForm => !source ? empty
    : qonto ? { ...emptyQontoLogin, login: source.account }
    : s3 ? { ...emptyS3Login, bucket: source.account.slice(source.account.indexOf('/') + 1), folder: source.folder, backup: formatFolderList((status?.backup ?? ['']).map(folder => folder || '/')) }
    : { ...empty, companyCode: source.account, user: source.user ?? '', folder: source.folder };
  // Someone came here to sign in: open the form once the source is known, and bring it into view.
  const started = useRef(false), formBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!startSignIn || started.current || !signIn) return;
    started.current = true;
    openForm(again());
  }, [startSignIn, signIn]);
  const formOpen = !!form;
  useEffect(() => { if (startSignIn && formOpen) formBox.current?.scrollIntoView?.({ block: 'start' }); }, [startSignIn, formOpen, !!mfa]);
  const alert = error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;
  return <section aria-labelledby="settings-source" className="space-y-2"><h3 id="settings-source" className="text-xs font-medium text-muted-foreground">Source</h3>
    {form ? null : alert}
    {!status ? <p role="status" className="text-sm text-muted-foreground">Loading source…</p> : source ? (
      <div className="space-y-2 rounded-lg border px-3 py-2.5">
        <div className="flex items-start gap-3"><Icon name="link" size={18} className="mt-0.5 text-muted-foreground"/>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{sourceLabel(source.provider)} · {source.account}</p>
            {source.user ? <p className="truncate text-xs text-muted-foreground">Signs in as {source.user}.</p> : qonto || s3 ? null : <p className="text-xs text-muted-foreground">Connect again to show which a3doc user it signs in as.</p>}
            <p className="truncate text-xs text-muted-foreground">{qonto ? 'Mirrors this Qonto account. Nothing here goes back to Qonto.' : s3 ? <>Mirrors {source.folder ? `the folder ${source.folder}` : 'the whole bucket'}. Uploads go on to the bucket.</> : <>Mirrors {source.folder ? `the folder ${source.folder}` : 'every folder'}. {source.canUpload ? 'Uploads go on to a3doc.' : 'This a3doc user can only read, so nothing can be uploaded here.'}</>}</p>
            <p className="text-xs text-muted-foreground">{binding?.lastSyncedAt ? `Last synced ${when(binding.lastSyncedAt)}.` : 'First sync under way.'}</p>
            {note && !signIn && (note.failed || report) ? <p className={`text-xs ${note.failed ? 'text-destructive' : 'text-muted-foreground'}`}>{note.text}</p> : null}
            {synced ? <p role="status" className={`text-xs ${synced.failed ? 'text-destructive' : 'text-muted-foreground'}`}>{synced.text}</p> : null}
          </div>
        </div>
        {signIn && !form ? <SourceSignInBanner signIn={signIn} provider={source.provider} waiting={status?.waiting} onSignIn={() => { if (!locked) openForm(again()); }}/> : null}
        <p className="text-xs text-muted-foreground">Folders and documents here follow {sourceLabel(source.provider)}, so they can't be renamed, moved or deleted in Canopy. Disconnecting keeps every file, and the space becomes an ordinary one.</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" disabled={locked || !!signIn} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : 'Sync now'}</Button>
          {signIn ? null : <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => openForm(again())}>Connect again</Button>}
          <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void run(disconnectSource)}>{busy && !form ? 'Disconnecting…' : 'Disconnect'}</Button>
        </div>
      </div>
    ) : (
      <div className="flex items-center gap-3 rounded-lg border px-3 py-2.5"><Icon name="cloud" size={18} className="text-muted-foreground"/>
        <div className="flex-1"><p className="text-sm font-medium">Canopy storage</p><p className="text-xs text-muted-foreground">Files stay in this install’s storage.</p></div>
        {!form ? <div className="flex flex-wrap gap-2"><Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => openForm(empty)}>Connect a3doc</Button><Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => openForm(emptyQontoLogin)}>Connect Qonto</Button><Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => openForm(emptyS3Login)}>Connect S3</Button></div> : null}
      </div>
    )}
    {/* These fields sit inside the settings form, where Enter would save the space and not the login. */}
    {source && s3 && !form ? <BackupFolders backup={status?.backup} disabled={locked} onSaved={async () => { await load(); onChanged(); }}/> : null}
    {form ? <div ref={formBox} role="group" aria-label={`Connect ${loginFormName(form)}`} className="space-y-2 rounded-lg border px-3 py-2.5"
      onKeyDown={event => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); } }}>
      {mfa ? <A3docMfaStep url={mfa.url} value={mfa.address} disabled={locked} onChange={address => setMfa({ ...mfa, address })}/> : <>
        {source?.provider === 'canopy.a3doc' && !isQontoLogin(form) && !isS3Login(form) ? <p className="text-sm">Type the password again, and the customer NIF/CIF if you entered one before: Canopy can’t show what it has saved. If a3doc asks for a code, the next step explains where to find it.</p> : null}
        <LoginFormFields value={form} disabled={locked} onChange={setForm}/>
      </>}
      {alert}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { closeForm(); setError(null); }}>Cancel</Button>
        {mfa ? <>
          <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => { setMfa(null); void connect(); }}>Start again</Button>
          <Button type="button" size="sm" disabled={locked || !mfa.address.trim()} onClick={submit}>{busy ? 'Signing in…' : 'Finish signing in'}</Button>
        </> : <Button type="button" size="sm" disabled={locked || !formReady} onClick={submit}>{busy ? 'Connecting…' : 'Connect'}</Button>}
      </div>
    </div> : null}
  </section>;
}
