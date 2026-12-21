import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpaceSettings } from '../../src/space-settings';
import { connectSource, isSourceMfa, requestSpace, spaceRequests, type QontoLogin, type SourceLogin, type SpaceRequest } from './api';
import { emptyLogin, emptyQontoLogin, emptyS3Login, loginFormName, loginFormPayload, loginFormReady, type LoginForm, type S3LoginForm } from './source-settings';

/**
 * Creating a space, as one flow for every screen that offers it (the v1 dialog, the v2 Spaces tab).
 * The platform owns provisioning; the flow follows its durable result instead of claiming success on enqueue.
 * A space can start on a source: the login waits in memory until the space exists, since a connection
 * binds to a space, and then goes to the same connect route space settings use. A refused login leaves
 * an ordinary space behind, so the flow stays on it until the person retries or moves on.
 */

/** One field of a login, for screens that draw the fields themselves. */
export interface LoginField { key: string; label: string; type?: 'password'; placeholder?: string; hint?: string }
/** The step between the two halves of a sign-in that asks for a code. */
export interface MfaCopy { intro: string; linkLabel: string; steps: string[]; addressLabel: string; addressPlaceholder: string }
/** Where a new space's files can live. The screens draw one choice per entry and know nothing else about them. */
export interface StorageChoice { id: string; icon: 'cloud' | 'link'; title: string; detail: string; intro?: string; fields?: LoginField[]; mfa?: MfaCopy }

export const STORAGE_CHOICES: readonly StorageChoice[] = [
  { id: 'canopy', icon: 'cloud', title: 'Canopy storage', detail: 'Files stay in this install’s storage.' },
  {
    id: 'a3doc', icon: 'link', title: 'a3doc folder', detail: 'The space mirrors a folder from your gestoría’s a3doc and keeps it in sync.',
    intro: 'The login your gestoría gave you for a3doc. The space then shows that folder’s documents and keeps them in sync.',
    fields: [
      { key: 'companyCode', label: 'Company code' }, { key: 'user', label: 'User' }, { key: 'password', label: 'Password', type: 'password' },
      { key: 'folder', label: 'a3doc folder', placeholder: 'Leave empty for every folder' },
      { key: 'customerId', label: 'Customer NIF/CIF for uploads (optional)' },
    ],
    mfa: {
      intro: 'a3doc wants to confirm that this is you. Keep this page open and follow these steps:',
      linkLabel: 'Open a3doc’s page',
      steps: [
        'a3doc emails a code to the address it has for this user. Enter the code there.',
        'When a3doc says to go back to the application, copy the whole address from the top of the browser. It starts with https://a3doc.wolterskluwer.es/mfa/success',
        'Come back here, paste it below and choose Finish signing in.',
      ],
      addressLabel: 'Address of a3doc’s last page', addressPlaceholder: 'https://a3doc.wolterskluwer.es/mfa/success?…',
    },
  },
  {
    id: 'qonto', icon: 'link', title: 'Qonto account', detail: 'The space holds your transactions, receipts, invoices and statements, and keeps them in sync.',
    intro: 'Find both in Qonto under Integrations and Partnerships, API key. The space then holds your transactions, receipts, invoices and statements, and keeps them in sync.',
    fields: [{ key: 'login', label: 'Login' }, { key: 'secretKey', label: 'Secret key', type: 'password' }],
  },
  {
    id: 's3', icon: 'link', title: 'S3 bucket', detail: 'Files stay on your own S3 storage, such as a Synology NAS. Only the backup folders you choose are copied into Canopy.',
    intro: 'An S3-compatible bucket, such as the S3 service on a Synology NAS. The space lists everything in it, and copies into Canopy’s storage only the files in the backup folders you name. The rest stays on your storage. Canopy reaches the bucket over the internet, so the endpoint needs a public address and a valid certificate.',
    fields: [
      { key: 'endpoint', label: 'Endpoint', placeholder: 'https://nas.example.com:8443 (blank for AWS)' },
      { key: 'bucket', label: 'Bucket' }, { key: 'accessKeyId', label: 'Access key ID' }, { key: 'secretAccessKey', label: 'Secret access key', type: 'password' },
      { key: 'region', label: 'Region (optional)', placeholder: 'us-east-1' },
      { key: 'folder', label: 'Folder in the bucket (optional)', placeholder: 'Leave empty for the whole bucket' },
      { key: 'backup', label: 'Backup folders (optional)', placeholder: 'Papers, Photos/2026', hint: 'Separate folders with commas (write \\, for a comma in a name). Leave this empty to copy nothing, or type / to copy everything.' },
    ],
  },
];
export type StorageId = (typeof STORAGE_CHOICES)[number]['id'];
export const DEFAULT_STORAGE: StorageId = 'canopy';
export const storageChoice = (id: StorageId) => STORAGE_CHOICES.find((choice) => choice.id === id) ?? STORAGE_CHOICES[0]!;

/** A space is shown as stuck, and a new one may be started, when its request has waited this long. */
export const STALLED_AFTER_MS = 5 * 60_000;

type Mfa = { slug: string; url: string; attempt: string; address: string };
const message = (error: unknown, fallback: string) => (error instanceof Error ? error.message || fallback : String(error));

export function useCreateSpace({ open, onCreated }: { open: boolean; onCreated: (slug: string) => void }) {
  const [icon, setIcon] = useState<SpaceSettings['icon']>('folder'), [color, setColor] = useState<SpaceSettings['color']>('#3b82f6');
  const [name, setName] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState<SpaceRequest | null>(null);
  const [statusMissing, setStatusMissing] = useState(false);
  const [checking, setChecking] = useState(true);
  const [checkFailed, setCheckFailed] = useState(false), [checkRetry, setCheckRetry] = useState(0);
  const [ignoredRequestId, setIgnoredRequestId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const [storage, setStorage] = useState<StorageId>(DEFAULT_STORAGE), [login, setLogin] = useState<SourceLogin>(emptyLogin), [qontoLogin, setQontoLogin] = useState<QontoLogin>(emptyQontoLogin);
  const [s3Login, setS3Login] = useState<S3LoginForm>(emptyS3Login);
  const held: LoginForm = storage === 'qonto' ? qontoLogin : storage === 's3' ? s3Login : login;
  const sourceName = loginFormName(held);
  const heldReady = loginFormReady(held);
  const [connecting, setConnecting] = useState(false), [connectFailed, setConnectFailed] = useState<{ slug: string; message: string } | null>(null);
  const active = useRef(true), slug = useRef('');
  /** The login for the request in flight; taken once, when that request is done. Never persisted. */
  const pendingLogin = useRef<{ requestId: string; login: LoginForm } | null>(null);
  /** The request already finished here: overlapping polls can each report it done before the effect stops. */
  const finished = useRef<string | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  /** A source may wait for a code before it connects the created space; the login is sent again with the address. */
  const [mfa, setMfa] = useState<Mfa | null>(null);
  const connect = async (space: string, value: LoginForm, address?: string) => {
    setConnecting(true);
    try {
      const result = await connectSource({ ...loginFormPayload(value), ...(address && mfa ? { mfaAddress: address, attempt: mfa.attempt } : {}) }, space);
      if (!active.current) return;
      setConnectFailed(null);
      if (isSourceMfa(result)) setMfa({ slug: space, ...result.mfa, address: '' });
      else onCreated(space);
    }
    catch (error) { if (active.current) setConnectFailed({ slug: space, message: error instanceof Error ? error.message || `Could not reach ${loginFormName(value)}.` : String(error) }); }
    finally { if (active.current) setConnecting(false); }
  };
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setChecking(true); setCheckFailed(false);
    spaceRequests().then(({requests}) => {
      if (!alive) return;
      setError(null);
      const pending = requests.filter(value => value.status === 'pending' && value.id !== ignoredRequestId)
        .sort((a,b) => (b.requestedAt ?? '').localeCompare(a.requestedAt ?? ''))[0];
      if (pending) {
        setRequest(current => current ?? pending);
        setName(current => current || pending.name);
      }
    }).catch(error => {
      if (alive) { setCheckFailed(true); setError(message(error, 'Could not check previous space requests.')); }
    }).finally(() => { if (alive) setChecking(false); });
    return () => { alive = false; };
  }, [open, checkRetry]);
  useEffect(() => {
    if (!open || !request || request.status !== 'pending') return;
    let alive = true;
    setStatusMissing(false);
    const finish = async (done: SpaceRequest) => {
      if (finished.current === done.id) return;
      finished.current = done.id;
      const waiting = pendingLogin.current?.requestId === done.id ? pendingLogin.current.login : null;
      pendingLogin.current = null;
      if (!waiting) { onCreated(done.slug); return; }
      await connect(done.slug, waiting);
    };
    const check = async () => {
      try {
        const result = (await spaceRequests()).requests.find(value => value.id === request.id);
        if (!alive) return;
        if (!result) { setStatusMissing(true); return; }
        setStatusMissing(false);
        setRequest(result); setError(null);
        if (result.status !== 'pending') slug.current = '';
        if (result.status === 'done') void finish(result);
      } catch (error) { if (alive) setError(message(error, 'Could not complete the request.')); }
    };
    const interval = setInterval(() => void check(), 3000); void check();
    return () => { alive = false; clearInterval(interval); };
  }, [open, request?.id, request?.status, onCreated]);
  useEffect(() => {
    if (!open || request?.status !== 'pending' || !request.requestedAt) return;
    const deadline = Date.parse(request.requestedAt) + STALLED_AFTER_MS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) { setNow(Date.now()); return; }
    // A timer can fire on the millisecond before Date.now reaches the deadline.
    const timer = setTimeout(() => setNow(current => Math.max(current, Date.now(), deadline)), remaining);
    return () => clearTimeout(timer);
  }, [open, request?.id, request?.requestedAt, request?.status]);
  const create = async () => {
    if (busy || checking || checkFailed || !name.trim() || request?.status === 'pending' || (storage !== DEFAULT_STORAGE && !heldReady)) return;
    setBusy(true); setError(null); setStatusMissing(false);
    // Keep the slug stable across an uncertain response so retry does not create two spaces.
    slug.current ||= `${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 45) || 'space'}-${crypto.randomUUID().slice(0, 8)}`;
    try { const result = await requestSpace(name.trim(), slug.current, {name:name.trim(),icon,color}); if (active.current) {
      pendingLogin.current = storage !== DEFAULT_STORAGE ? { requestId: result.id, login: held } : null;
      setRequest({ ...result, status: 'pending', error: null, requestedAt: new Date().toISOString() });
    } }
    catch (error) { if (active.current) setError(message(error, 'Could not complete the request.')); }
    finally { if (active.current) setBusy(false); }
  };
  const retryConnect = () => {
    if (connecting || !heldReady) return;
    if (mfa) { if (mfa.address.trim()) void connect(mfa.slug, held, mfa.address.trim()); }
    else if (connectFailed) void connect(connectFailed.slug, held);
  };
  const loginLocked = busy || request?.status === 'pending' || connecting || mfa !== null;
  const locked = loginLocked || connectFailed !== null;
  const stalled = !!(request?.status === 'pending' && request.requestedAt && now - Date.parse(request.requestedAt) >= STALLED_AFTER_MS);
  const loginWaits = request?.status === 'pending' && pendingLogin.current?.requestId === request.id;
  // Polling stops with the dialog, and with it the only chance to use a held login.
  const holdingLogin = connecting || (!!loginWaits && !stalled);
  const setHeld = (next: LoginForm) => (storage === 'qonto' ? setQontoLogin(next as QontoLogin) : storage === 's3' ? setS3Login(next as S3LoginForm) : setLogin(next as SourceLogin));
  const rename = (value: string) => { setName(value); slug.current = ''; if (request?.status !== 'pending') setRequest(null); };
  const startDifferent = () => { if (!request) return; setIgnoredRequestId(request.id); setRequest(null); setName(''); slug.current = ''; setError(null); setStatusMissing(false); };
  /** Sign in again from the start, for a new code. */
  const startAgain = () => { if (!mfa) return; const space = mfa.slug; setMfa(null); void connect(space, held); };
  const openWithoutLogin = () => { if (mfa) onCreated(mfa.slug); };
  const openCreated = () => { if (connectFailed) onCreated(connectFailed.slug); };
  const submit = () => { if (connectFailed || mfa) retryConnect(); else void create(); };
  const submitDisabled = mfa ? connecting || !mfa.address.trim() : connectFailed ? connecting || !heldReady : busy || checking || checkFailed || !name.trim() || locked || (storage !== DEFAULT_STORAGE && !heldReady);
  const submitLabel = mfa ? (connecting ? 'Signing in…' : 'Finish signing in') : connectFailed ? (connecting ? 'Connecting…' : 'Try again') : busy ? 'Requesting…' : request?.status === 'failed' ? 'Retry creation' : 'Create space';
  /** The one line that says where the request is, or nothing before there is one. */
  const progress = !request ? null
    : request.status === 'pending' ? (loginWaits ? `Creating your space… ${sourceName} connects once it is ready, so keep this page open.` : 'Creating your space… You can close this dialog and return to check its progress.')
    : request.status === 'failed' ? `Could not create the space: ${request.error ?? 'The platform refused the request.'}`
    : connecting ? `Space created. Connecting ${sourceName}…` : mfa ? `Space created. ${sourceName} asks for a code before it connects.` : 'Space created.';
  const failedAdvice = connectFailed ? `It is an ordinary space for now. ${mfa ? 'Check the address, or start again for a new code' : storage === 's3' ? 'Check the details and try again' : 'Correct the login and try again'}, or open the space and connect ${sourceName} later from its space settings.` : null;
  const stalledAdvice = stalled ? `This request is still waiting. It may finish later, even if you start a different space.${loginWaits ? ` ${sourceName} only connects while this dialog is open; otherwise connect it later from the space’s settings.` : ''}` : null;
  const retryCheck = useCallback(() => setCheckRetry(value => value + 1), []);
  return {
    icon, setIcon, color, setColor, name, rename, storage, setStorage, held, setHeld, heldReady, sourceName,
    busy, checking, checkFailed, retryCheck, error, statusMissing, request, progress,
    connecting, connectFailed, failedAdvice, stalled, stalledAdvice, startDifferent,
    mfa, setMfa, startAgain, openWithoutLogin, openCreated,
    loginLocked, locked, holdingLogin, submit, submitDisabled, submitLabel,
  };
}
export type CreateSpace = ReturnType<typeof useCreateSpace>;
