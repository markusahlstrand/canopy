/** A deleted space, taken out of everything this browser saved of it, and told to the other tabs. */
import { unselectSite } from './api';
import { forgetOfflineSpace } from './offline-content';
import { forgetScheduleSpace } from './schedule-store';
import { forgetMirrored } from './scope-mirror';

type Removed = { slug: string; principal?: string };
const CHANNEL = 'canopy-space-removed';
// One object to say and to hear: a channel never delivers to the one that posted, so a tab is not told its own news.
let shared: BroadcastChannel | undefined;
const channel = () => (typeof BroadcastChannel === 'undefined' ? null : (shared ??= new BroadcastChannel(CHANNEL)));

/** `principal` is who the reader was in the space, which its saved names and tasks are kept under. */
export async function forgetSpace(slug: string, principal?: string): Promise<void> {
  unselectSite(slug);
  // Each store on its own: one that is blocked must not keep the others' copy.
  await Promise.allSettled([
    principal ? forgetMirrored(principal) : null,
    forgetOfflineSpace(slug),
    forgetScheduleSpace(slug, principal),
  ]);
}

export function announceRemoved(slug: string, principal?: string): void {
  channel()?.postMessage({ slug, principal } satisfies Removed);
}

export function onSpaceRemoved(listener: (slug: string, principal?: string) => void): () => void {
  const heard = ({ data }: MessageEvent<Removed>) => listener(data.slug, data.principal);
  channel()?.addEventListener('message', heard);
  return () => channel()?.removeEventListener('message', heard);
}
