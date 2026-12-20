/** A deleted space, taken out of everything this browser saved of it, and told to the other tabs. */
import { offlineSiteKey, unselectSite } from './api';
import { forgetOfflineSpace } from './offline-content';
import { forgetScheduleSpace } from './schedule-store';
import { forgetMirrored, savedPrincipal } from './scope-mirror';

type Removed = { slug: string; principal?: string };
const CHANNEL = 'canopy-space-removed';
// One object to say and to hear: a channel never delivers to the one that posted, so a tab is not told its own news.
let shared: BroadcastChannel | undefined;
const channel = () => (typeof BroadcastChannel === 'undefined' ? null : (shared ??= new BroadcastChannel(CHANNEL)));

/**
 * Who the reader was in the space, which its saved names and tasks are kept under. Without an answer
 * from the network, the browser's own note tells. Ask before telling the other tabs, so they get it too.
 */
export async function readerOf(slug: string, principal?: string): Promise<string | undefined> {
  return principal ?? (await savedPrincipal(offlineSiteKey(slug)).catch(() => null)) ?? undefined;
}

export async function forgetSpace(slug: string, principal?: string): Promise<void> {
  const who = await readerOf(slug, principal);
  // Each store on its own: one that is blocked must not keep the others' copy.
  await Promise.allSettled([
    who ? forgetMirrored(who) : null,
    forgetOfflineSpace(slug),
    forgetScheduleSpace(slug, who),
  ]);
  // Last: until then the screen still showing the space sends what it does to that space, not to home.
  unselectSite(slug);
}

export function announceRemoved(slug: string, principal?: string): void {
  channel()?.postMessage({ slug, principal } satisfies Removed);
}

export function onSpaceRemoved(listener: (slug: string, principal?: string) => void): () => void {
  const heard = ({ data }: MessageEvent<Removed>) => listener(data.slug, data.principal);
  channel()?.addEventListener('message', heard);
  return () => channel()?.removeEventListener('message', heard);
}
