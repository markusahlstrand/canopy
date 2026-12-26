/**
 * Uploads straight from the browser to a space's own storage (a bucket), for files larger than the
 * ordinary upload takes. The bytes go to the storage on links the platform signs; this page never holds
 * a key. Each of the five steps is one of the drive's own routes (`/api/files/upload/:step`), which
 * checks that the person may write to the folder, every time.
 *
 * Where the platform does not offer it (its switch is off, or no platform at all) the start answers
 * `not_found`, and the upload panel goes the ordinary way. A space whose source is not a bucket answers
 * `not_a_bucket_space`, which ends the same.
 */
import {
  abortSourceUpload,
  createSourceUploadQueue,
  defaultSourcePut,
  readStepAnswer,
  sourceUploadFingerprint,
  SourceUploadError,
  SourceUploadStepError,
  type QueuedUpload,
  type SourcePut,
  type SourceUploadQueue,
  type SourceUploadSession,
  type SourceUploadSteps,
} from '@substrat-run/app-client/source-upload';
import { humanSize } from '../../human-size';

export const SOURCE_UPLOAD_ROUTE = '/api/files/upload';

/**
 * A step's answer, as `readStepAnswer` reads it, keeping the problem's `detail` as the error's message:
 * the drive's own words for a refusal of its own (a taken name, one held by a file in the trash).
 */
async function readAnswer(response: Response): Promise<unknown> {
  if (response.ok) return readStepAnswer(response);
  const detail = await response
    .clone()
    .json()
    .then((p: { detail?: unknown }) => (typeof p?.detail === 'string' ? p.detail : undefined), () => undefined);
  try {
    return await readStepAnswer(response);
  } catch (error) {
    if (!(error instanceof SourceUploadStepError) || !detail) throw error;
    const { reason, code, status, retryAfterSeconds } = error;
    throw new SourceUploadStepError(detail, {
      ...(reason ? { reason } : {}),
      ...(code ? { code } : {}),
      ...(status ? { status } : {}),
      ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    });
  }
}

/**
 * The five steps for one folder, each a same-origin JSON POST with the person's own cookie, naming the
 * space it is for (`x-site`) as the ordinary upload does: the worker picks the space from it.
 */
export function sourceSteps(folderId: string, site?: string, fetchImpl: typeof fetch = (...args) => fetch(...args)): SourceUploadSteps {
  const call = async (step: string, body: unknown, signal: AbortSignal) =>
    readAnswer(
      await fetchImpl(`${SOURCE_UPLOAD_ROUTE}/${step}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(site ? { 'x-site': site } : {}) },
        body: JSON.stringify(body),
        signal,
      }),
    );
  return {
    start: (file, { signal }) =>
      call('start', { folderId, name: file.name, size: file.size, contentType: file.type }, signal) as ReturnType<SourceUploadSteps['start']>,
    parts: (sessionId, parts, { signal }) => call('parts', { sessionId, parts }, signal) as ReturnType<SourceUploadSteps['parts']>,
    status: (sessionId, { signal }) => call('status', { sessionId }, signal) as ReturnType<SourceUploadSteps['status']>,
    complete: (sessionId, etags, { signal }) =>
      call('complete', { sessionId, ...(etags ? { etags } : {}) }, signal) as ReturnType<SourceUploadSteps['complete']>,
    abort: async (sessionId, { signal }) => {
      await call('abort', { sessionId }, signal);
    },
  };
}

// ── What a reload must not lose ────────────────────────────────────────────────────────────────────

/** One upload a reload interrupted: enough to carry it on when the same file is picked again. Holds no secret. */
export interface Unfinished {
  space: string;
  folderId: string;
  path: string;
  session: SourceUploadSession;
  savedAt: number;
}
const STORE = 'canopy.source-uploads.v1';
/** A session the platform has let lapse (24 hours idle) is not offered after this. */
const KEPT_MS = 24 * 60 * 60 * 1000;

function readAll(now = Date.now()): Unfinished[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) ?? '[]') as Unfinished[];
    return Array.isArray(list)
      ? list.filter((u) => u?.session?.sessionId && now - u.savedAt < KEPT_MS && (!u.session.expiresAt || Date.parse(u.session.expiresAt) > now))
      : [];
  } catch {
    return [];
  }
}
function writeAll(list: Unfinished[]) {
  try {
    if (list.length) localStorage.setItem(STORE, JSON.stringify(list));
    else localStorage.removeItem(STORE);
  } catch {
    // A full or blocked store only loses the resume.
  }
}
export const unfinished = (space: string, folderId?: string) =>
  readAll().filter((u) => u.space === space && (folderId === undefined || u.folderId === folderId));
export function remember(entry: Omit<Unfinished, 'savedAt'>) {
  writeAll([...readAll().filter((u) => u.session.sessionId !== entry.session.sessionId), { ...entry, savedAt: Date.now() }]);
}
export function forget(sessionId: string) {
  writeAll(readAll().filter((u) => u.session.sessionId !== sessionId));
}
/** The interrupted upload of this very file into this folder, by name, size and last-modified time. */
export function resumeFor(space: string, folderId: string, file: File): SourceUploadSession | undefined {
  const mark = sourceUploadFingerprint(file);
  return unfinished(space, folderId).find(
    (u) => u.session.file.name === mark.name && u.session.file.size === mark.size && u.session.file.lastModified === mark.lastModified,
  )?.session;
}
/**
 * The person will not carry it on: end it at the storage too, and then forget it. Forgotten only once the
 * abort is confirmed (or the session is known to be gone): one that fails or runs out of time throws, and
 * the record stays to be discarded again.
 */
export async function discard(entry: Unfinished, fetchImpl?: typeof fetch, timeoutMs = 10_000) {
  await abortSourceUpload(sourceSteps(entry.folderId, entry.space, fetchImpl), entry.session.sessionId, { signal: AbortSignal.timeout(timeoutMs) });
  forget(entry.session.sessionId);
}

// ── One file ───────────────────────────────────────────────────────────────────────────────────────

export type DirectOutcome =
  | { kind: 'done'; itemId: string; resumed: boolean }
  /** Not offered here: upload it the ordinary way. */
  | { kind: 'ordinary' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string; /** Trying it again ends the same way. */ final: boolean; /** Picking the same file again carries it on. */ resumable: boolean };

let shared: SourceUploadQueue | undefined;
/** One queue for the page: it keeps the platform's limits on uploads open at once. */
export const directQueue = () => (shared ??= createSourceUploadQueue());

/** What the person is told for each way an upload can end without a file. */
export function explain(error: unknown, file: { size: number }, storageRefused = false): Exclude<DirectOutcome, { kind: 'done' | 'cancelled' }> {
  if (!(error instanceof SourceUploadError)) return { kind: 'failed', message: 'The upload failed. Try again.', final: false, resumable: false };
  const { reason, code, kind } = error;
  if (code === 'not_found' && !reason) return { kind: 'ordinary' };
  if (reason === 'not_a_bucket_space') return { kind: 'ordinary' };
  const final = (message: string) => ({ kind: 'failed' as const, message, final: true, resumable: false });
  switch (reason) {
    case 'source_item_exists': {
      // The drive's own words (which also tell a name held by a file in the trash) travel as the step's error.
      const said = [error.message, error.cause instanceof Error ? error.cause.message : ''].find((m) => m.startsWith('This folder'));
      return final(said ?? 'A file with this name is already in this folder. Rename the file and upload it again.');
    }
    case 'source_write_refused':
      return final("This folder's storage is connected to read only. The space's owner can allow uploads to it.");
    case 'source_upload_too_large':
      return final(`It is ${humanSize(file.size)}, more than this storage takes.`);
    case 'source_type_refused':
      return final('Files of this type cannot be uploaded here.');
    case 'source_name_refused':
      return final('The storage does not take this file name. Rename the file and upload it again.');
    case 'source_disconnected':
    case 'source_credential_refused':
    case 'source_presign_unsupported':
      return final("The space's storage could not be reached with its saved settings. The space's owner can check the connection.");
    case 'source_upload_expired':
    case 'source_upload_refused':
      // Also what a resume is told when the upload was finished after all, its answer lost on the way.
      return { kind: 'failed', message: 'This upload has ended and cannot be carried on. If the file is not in the folder, upload it again.', final: false, resumable: false };
    case 'folder_gone':
      return final('The folder is gone.');
  }
  if (code === 'permission_denied' || code === 'forbidden') return final('You may not upload into this folder.');
  if (code === 'rate_limited') return { kind: 'failed', message: 'Too many uploads are open at once. Let one finish, then try again.', final: false, resumable: false };
  if (kind === 'too-large') return final(`It is ${humanSize(file.size)}, more than a file may be.`);
  if (kind === 'failed' && storageRefused)
    return {
      kind: 'failed',
      message: "The storage refused this page. Its CORS rule must allow this site; the space's owner can add it.",
      final: false,
      resumable: error.resumable,
    };
  if (kind === 'failed')
    return {
      kind: 'failed',
      message: error.resumable ? 'The upload stopped. Pick the same file again to carry on where it stopped.' : 'The upload failed. Try again.',
      final: false,
      resumable: error.resumable,
    };
  return { kind: 'failed', message: error.message || 'The upload failed. Try again.', final: false, resumable: error.resumable };
}

/**
 * A storage that refuses the page by its CORS rule looks to the page like a dropped connection, while
 * the page is plainly online. A put that never got through, from a browser that says it is online,
 * with not one put answered, is read as that.
 */
export function watchStorage(put: SourcePut = defaultSourcePut) {
  let answered = 0,
    dropped = 0;
  const watched: SourcePut = async (request) => {
    try {
      const response = await put(request);
      answered++;
      return response;
    } catch (e) {
      if (!request.signal.aborted) dropped++;
      throw e;
    }
  };
  return {
    put: watched,
    get refused() {
      return dropped > 0 && answered === 0 && (typeof navigator === 'undefined' || navigator.onLine !== false);
    },
  };
}

export interface DirectUpload {
  space: string;
  folderId: string;
  path: string;
  file: File;
  onProgress?: (loaded: number, total: number) => void;
  /** Handed the queued upload as soon as it is, so the panel can cancel it. */
  onQueued?: (upload: QueuedUpload) => void;
  queue?: SourceUploadQueue;
  fetchImpl?: typeof fetch;
  put?: SourcePut;
}

/** Upload one file to the space's storage, carrying on an interrupted upload of the same file. */
export async function uploadDirect(options: DirectUpload): Promise<DirectOutcome> {
  const { space, folderId, path, file } = options;
  const storage = watchStorage(options.put);
  const resume = resumeFor(space, folderId, file);
  const queue = options.queue ?? directQueue();
  const queued = queue.add(file, sourceSteps(folderId, space, options.fetchImpl), {
    put: storage.put,
    ...(resume ? { resume } : {}),
    onProgress: ({ loaded, total }) => options.onProgress?.(loaded, total),
    onSession: (session) => remember({ space, folderId, path, session }),
  });
  options.onQueued?.(queued);
  try {
    const result = await queued.done;
    forget(result.sessionId);
    return { kind: 'done', itemId: result.itemId, resumed: result.resumed };
  } catch (error) {
    const sessionId = error instanceof SourceUploadError ? error.sessionId : undefined;
    if (error instanceof SourceUploadError && error.kind === 'cancelled') {
      if (sessionId) forget(sessionId);
      return { kind: 'cancelled' };
    }
    const outcome = explain(error, file, storage.refused);
    // A resume that could not carry on starts afresh next time, and the old session is let go.
    if (sessionId && !(error instanceof SourceUploadError && error.resumable)) forget(sessionId);
    if (resume && error instanceof SourceUploadError && error.kind === 'different-file') forget(resume.sessionId);
    return outcome;
  } finally {
    // The queue keeps ended files (and the File each holds) until told; what a resume needs is kept above.
    queue.clearEnded();
  }
}
