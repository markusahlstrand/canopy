/** What is decided about a document shown from the space's own storage, apart from drawing it (`at-source.tsx`). */

export type SourceKind = 'video' | 'audio' | 'image' | 'pdf' | 'other';
/**
 * By the name alone, as the platform chooses the type its link answers with: nothing else is known of a file
 * Canopy never held. Only what a link shows rather than downloads, and what a browser plays.
 */
const KINDS: Record<Exclude<SourceKind, 'other'>, readonly string[]> = {
  video: ['mp4', 'm4v', 'mov', 'webm'],
  audio: ['mp3', 'm4a', 'wav', 'ogg', 'flac'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'],
  pdf: ['pdf'],
};
export const extensionOf = (name: string) => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
export function sourceKind(name: string): SourceKind {
  const ext = extensionOf(name);
  return (Object.keys(KINDS) as (keyof typeof KINDS)[]).find((kind) => KINDS[kind].includes(ext)) ?? 'other';
}

const MIME: Record<string, string> = { mov: 'video/quicktime', m4v: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
/** The type to choose a player by, of a film or a sound. Nothing for what is not played. */
export function playedAs(name: string): string | undefined {
  const kind = sourceKind(name);
  const ext = extensionOf(name);
  return kind === 'video' || kind === 'audio' ? (MIME[ext] ?? `${kind}/${ext}`) : undefined;
}

/** A name a film stored in pieces may have (`pieces.ts`). */
export const mayBeInPieces = (name: string) => ['mp4', 'm4v', 'mov', 'm4a'].includes(extensionOf(name));

export interface Place { time: number; playing: boolean; rate: number }
/**
 * Where a player that stopped goes on with a new link, or null when a new link is no help: it never got as far
 * as knowing what the file is, or it stopped at the very place it was last helped on from.
 */
export function whereToResume(now: Place & { loaded: boolean }, last?: number): Place | null {
  if (!now.loaded || !Number.isFinite(now.time)) return null;
  if (last !== undefined && Math.abs(now.time - last) < 0.5) return null;
  return { time: now.time, playing: now.playing, rate: now.rate };
}

/** Why it is not shown, for a person. `at: 'storage'` when no link is to be had, so a download fails as well. */
export interface Failure { why: string; again: boolean; at: 'storage' | 'browser' }
const REFUSED: Record<string, string> = {
  source_presign_unsupported:
    'Your storage could not be opened from the browser. Connect it again in the space’s settings. If that does not help, it does not answer links the way it has to.',
  source_credential_refused: 'The storage refused the connection’s key. Connect it again in the space’s settings.',
  source_disconnected: 'The connection to the storage is not working. Check it in the space’s settings.',
  source_item_gone: 'The file is no longer where it was in your storage. Check the storage for changes in the space’s settings.',
};
export function failureOf(problem: { status: number; reason?: unknown; code?: unknown; detail?: unknown } | null): Failure {
  // There is a link, so it is the file: a film may be of a kind only some browsers play.
  if (!problem) return { why: 'Your browser could not show this file. It may be of a kind it does not play. Download it to open it in another program.', again: true, at: 'browser' };
  const { status, reason, detail } = problem;
  if (typeof reason === 'string' && REFUSED[reason]) return { why: REFUSED[reason], again: true, at: 'storage' };
  if (status === 404) return { why: 'Files kept only in your storage can’t be opened here yet: that is not switched on.', again: false, at: 'storage' };
  if (status === 429) return { why: 'Too many files were opened from your storage in a short time. Try again in a while.', again: true, at: 'storage' };
  // Canopy's own refusal, written for the person.
  if (status === 409 && !reason && typeof detail === 'string') return { why: detail, again: true, at: 'storage' };
  return { why: 'Your storage could not be reached. Try again.', again: true, at: 'storage' };
}
