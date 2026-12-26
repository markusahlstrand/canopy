import {
  abortSourceUpload,
  readStepAnswer,
  SourceUploadError,
  sourceUploadFingerprint,
  uploadSourceFile,
  type SourceUploadSession,
  type SourceUploadSteps,
} from '@substrat-run/app-client/source-upload';

/**
 * A file too large to go through Canopy, sent from this browser straight to the space's own storage in
 * parts. The platform signs each part's link; Canopy never holds the file or the key.
 *
 * What has arrived stays at the storage for a day, so one that stops (the connection, a closed tab) goes on
 * where it was when the same file is chosen for the same folder again. What that takes is kept in this
 * browser and holds no secret.
 */
export type LargeTarget = { space: string; folderId: string };
type Kept = SourceUploadSession & LargeTarget & { at: number };

const KEY = 'canopy:large-uploads';
/** The platform ends an upload nobody has asked about for a day. */
const DAY = 24 * 60 * 60_000;

function kept(): Kept[] {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? '[]') as Kept[];
    return Array.isArray(all) ? all.filter((one) => one?.sessionId && one.file && Date.now() - one.at < DAY) : [];
  } catch {
    return [];
  }
}
function keep(all: Kept[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all.slice(-20)));
  } catch {
    // Without it an upload that stops starts over.
  }
}
const forget = (sessionId: string) => keep(kept().filter((one) => one.sessionId !== sessionId));

/** Is part of this file at the storage already? */
export function begun(to: LargeTarget, file: File): Kept | undefined {
  const is = sourceUploadFingerprint(file);
  return kept().find(
    (one) => one.space === to.space && one.folderId === to.folderId && one.file.name === is.name && one.file.size === is.size && one.file.lastModified === is.lastModified,
  );
}

/** The five steps, asked for in the space the folder is in. `said` keeps Canopy's own reason, where it gave one. */
function stepsOf({ space, folderId }: LargeTarget, said: { why?: string }): SourceUploadSteps {
  const ask = async (step: string, body: object, signal: AbortSignal) => {
    // boundary-lint-allow R14 the upload route is the platform's own mount (`mountSourceUpload`), not an operation the generated client has: it answers signed links, never the proof the operation answers
    const response = await fetch(`/api/source/upload/${step}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-site': space },
      body: JSON.stringify(body),
      signal,
    });
    // boundary-lint-end R14
    said.why = undefined;
    if (!response.ok) {
      const problem = (await response.clone().json().catch(() => null)) as { detail?: unknown; reason?: unknown } | null;
      // With a reason it is the platform's, whose detail is not for a person.
      if (step === 'start' && !problem?.reason && response.status < 500 && ![401, 404, 429].includes(response.status) && typeof problem?.detail === 'string') said.why = problem.detail;
    }
    return readStepAnswer(response);
  };
  return {
    start: ({ name, size, type }, { signal }) => ask('start', { folderId, name, size, contentType: type }, signal) as never,
    parts: (sessionId, parts, { signal }) => ask('parts', { sessionId, parts }, signal) as never,
    status: (sessionId, { signal }) => ask('status', { sessionId }, signal) as never,
    complete: (sessionId, etags, { signal }) => ask('complete', { sessionId, ...(etags ? { etags } : {}) }, signal) as never,
    abort: async (sessionId, { signal }) => void (await ask('abort', { sessionId }, signal)),
  };
}

const NOT_YET = 'Files this large go straight to your storage, and that is not switched on yet. Nothing was sent.';
const REFUSED: Record<string, string> = {
  source_write_refused: 'The platform only lets this space read its storage. Allow uploads to the folder where the connection is managed, then try again.',
  source_presign_unsupported: 'This space was connected before files this large could be sent. Connect its storage again, with a key for large uploads.',
  source_credential_refused: 'The storage refused the key for large uploads, or none was given. Connect the storage again, with that key.',
  source_disconnected: 'The connection to the storage is not working. Check it in the space’s settings.',
  source_name_refused: 'Your storage can’t take the name of the file, or of a folder it goes in. Give it a simpler name.',
  source_upload_too_large: 'The file is larger than your storage takes.',
  source_item_exists: 'Your storage already has a file by this name in this folder. Give this one another name.',
  source_upload_expired: 'The upload was left for too long. Start it again.',
  source_upload_refused: 'The upload can’t go on. Start it again.',
};

/** What went wrong, for a person, and whether trying again can help. */
export function largeFailure(error: unknown, said?: string): { why: string; final: boolean } {
  if (said) return { why: said, final: true };
  if (!(error instanceof SourceUploadError)) return { why: 'The upload failed. Try again.', final: false };
  const { kind, reason, code } = error;
  if (reason && REFUSED[reason]) return { why: REFUSED[reason], final: !reason.startsWith('source_upload_') || reason === 'source_upload_too_large' };
  if (code === 'rate_limited') return { why: 'Too many large uploads are open. Try again in a while.', final: false };
  if (code === 'not_found' && !error.sessionId) return { why: NOT_YET, final: true };
  if (code === 'forbidden' || code === 'unauthenticated') return { why: 'You may not add files here.', final: true };
  if (error.resumable)
    return { why: 'The connection to your storage was lost. What has arrived is kept: try again and it goes on from there. If it stops at once each time, the storage may not take uploads from this address (CORS).', final: false };
  return { why: 'The upload failed. Try again.', final: false };
}

/** Another tab is sending this very upload. */
export class SentElsewhere extends Error {}

/** One tab at a time: two that went on with the same upload would send the parts twice. */
async function alone<T>(name: string, act: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return act();
  return navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new SentElsewhere();
    return act();
  });
}

/** Send it, or go on with what was sent before. Throws what {@link largeFailure} puts in words, with `said` beside it. */
export async function sendLarge(to: LargeTarget, file: File, { signal, onProgress }: { signal: AbortSignal; onProgress: (loaded: number) => void }): Promise<void> {
  const said: { why?: string } = {};
  const steps = stepsOf(to, said);
  const print = sourceUploadFingerprint(file);
  const send = async (resume?: Kept) => {
    try {
      const done = await uploadSourceFile(file, steps, {
        signal,
        onProgress: ({ loaded }) => onProgress(loaded),
        onSession: (session) => keep([...kept().filter((one) => one.sessionId !== session.sessionId), { ...session, ...to, at: Date.now() }]),
        ...(resume ? { resume } : {}),
      });
      forget(done.sessionId);
    } catch (error) {
      if (error instanceof SourceUploadError && error.sessionId && !error.resumable) forget(error.sessionId);
      throw error;
    }
  };
  const run = async () => {
    const before = begun(to, file);
    if (before) {
      try {
        return await send(before);
      } catch (error) {
        // It ended meanwhile, so nothing of it is left to go on with.
        if (!(error instanceof SourceUploadError) || !['source_upload_expired', 'source_upload_refused'].includes(error.reason ?? '')) throw error;
        forget(before.sessionId);
        onProgress(0);
      }
    }
    try {
      return await send();
    } catch (error) {
      // A person has five open at the most, and one that was left counts for a day: the oldest makes room.
      const oldest = kept().filter((one) => one.space === to.space).sort((a, b) => a.at - b.at)[0];
      if (!(error instanceof SourceUploadError) || error.code !== 'rate_limited' || error.sessionId || !oldest) throw error;
      const freed = await alone(lockOf(oldest, oldest.file), () => abortSourceUpload(steps, oldest.sessionId)).then(
        () => true,
        // On its way in another tab: it is not one that was left.
        () => false,
      );
      if (!freed) throw error;
      forget(oldest.sessionId);
      return send();
    }
  };
  try {
    await alone(lockOf(to, print), run);
  } catch (error) {
    if (error instanceof SentElsewhere) throw Object.assign(new Error('This file is already being sent in another tab.'), { said: 'This file is already being sent in another tab.' });
    throw Object.assign(error as Error, { said: said.why });
  }
}
const lockOf = (to: LargeTarget, file: { name: string; size: number }) => `canopy-upload:${to.space}:${to.folderId}:${file.size}:${file.name}`;
