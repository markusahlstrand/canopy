import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpaceSettings } from '../../src/space-settings';
import { requestSpace, spaceRequests, type SpaceRequest } from './api';

/**
 * Creating a space, as one flow for every screen that offers it (the v1 dialog, the v2 Spaces tab).
 * The platform owns provisioning; the flow follows its durable result instead of claiming success on enqueue.
 * Every space starts on Canopy's own storage. A connection binds to a space, so a source is connected
 * from the space's settings once it exists.
 */

/** A space is shown as stuck, and a new one may be started, when its request has waited this long. */
export const STALLED_AFTER_MS = 5 * 60_000;

const message = (error: unknown, fallback: string) => (error instanceof Error ? error.message || fallback : String(error));

/** `reading`: a model reads the space's documents unless the person says no. Only a form that shows the choice may ask for it. */
export function useCreateSpace({ open, onCreated, reading = false }: { open: boolean; onCreated: (slug: string) => void; reading?: boolean }) {
  const [reads, setReads] = useState(reading);
  const [icon, setIcon] = useState<SpaceSettings['icon']>('folder'), [color, setColor] = useState<SpaceSettings['color']>('#3b82f6');
  const [name, setName] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState<SpaceRequest | null>(null);
  const [statusMissing, setStatusMissing] = useState(false);
  const [checking, setChecking] = useState(true);
  const [checkFailed, setCheckFailed] = useState(false), [checkRetry, setCheckRetry] = useState(0);
  const [ignoredRequestId, setIgnoredRequestId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const active = useRef(true), slug = useRef('');
  /** The request already finished here: overlapping polls can each report it done before the effect stops. */
  const finished = useRef<string | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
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
    const finish = (done: SpaceRequest) => {
      if (finished.current === done.id) return;
      finished.current = done.id;
      onCreated(done.slug);
    };
    const check = async () => {
      try {
        const result = (await spaceRequests()).requests.find(value => value.id === request.id);
        if (!alive) return;
        if (!result) { setStatusMissing(true); return; }
        setStatusMissing(false);
        setRequest(result); setError(null);
        if (result.status !== 'pending') slug.current = '';
        if (result.status === 'done') finish(result);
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
    if (busy || checking || checkFailed || !name.trim() || request?.status === 'pending') return;
    setBusy(true); setError(null); setStatusMissing(false);
    // Keep the slug stable across an uncertain response so retry does not create two spaces.
    slug.current ||= `${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 45) || 'space'}-${crypto.randomUUID().slice(0, 8)}`;
    try { const result = await requestSpace(name.trim(), slug.current, {name:name.trim(),icon,color,...(reads ? {autoLabel:true,extractEntities:true} : {})}); if (active.current) {
      setRequest({ ...result, status: 'pending', error: null, requestedAt: new Date().toISOString() });
    } }
    catch (error) { if (active.current) setError(message(error, 'Could not complete the request.')); }
    finally { if (active.current) setBusy(false); }
  };
  const locked = busy || request?.status === 'pending';
  const stalled = !!(request?.status === 'pending' && request.requestedAt && now - Date.parse(request.requestedAt) >= STALLED_AFTER_MS);
  const rename = (value: string) => { setName(value); slug.current = ''; if (request?.status !== 'pending') setRequest(null); };
  const startDifferent = () => { if (!request) return; setIgnoredRequestId(request.id); setRequest(null); setName(''); slug.current = ''; setError(null); setStatusMissing(false); };
  const submit = () => void create();
  const submitDisabled = checking || checkFailed || !name.trim() || locked;
  const submitLabel = busy ? 'Requesting…' : request?.status === 'failed' ? 'Retry creation' : 'Create space';
  /** The one line that says where the request is, or nothing before there is one. */
  const progress = !request ? null
    : request.status === 'pending' ? 'Creating your space… You can close this dialog and return to check its progress.'
    : request.status === 'failed' ? `Could not create the space: ${request.error ?? 'The platform refused the request.'}`
    : 'Space created.';
  const stalledAdvice = stalled ? 'This request is still waiting. It may finish later, even if you start a different space.' : null;
  const retryCheck = useCallback(() => setCheckRetry(value => value + 1), []);
  return {
    icon, setIcon, color, setColor, reads, setReads, name, rename,
    busy, checking, checkFailed, retryCheck, error, statusMissing, request, progress,
    stalled, stalledAdvice, startDifferent,
    locked, submit, submitDisabled, submitLabel,
  };
}
export type CreateSpace = ReturnType<typeof useCreateSpace>;
