/** Signing out, which ends Canopy in every tab of this browser. */
import { clearTree } from './tree-store';

const CHANNEL = 'canopy-signed-out';
// One object to say and to hear: a channel never delivers to the one that posted, so a tab is not told its own news.
let shared: BroadcastChannel | undefined;
const channel = () => (typeof BroadcastChannel === 'undefined' ? null : (shared ??= new BroadcastChannel(CHANNEL)));

/** Leaves nothing in the browser of what the person could read. */
export async function clearForSignOut(): Promise<void> {
  channel()?.postMessage(null);
  await clearTree();
}
export function onSignedOut(listener: () => void): () => void {
  const heard = () => listener();
  channel()?.addEventListener('message', heard);
  return () => channel()?.removeEventListener('message', heard);
}

/** What the first version of Canopy kept in this browser: names, tasks and files for use offline, and its choices. */
export function clearFirstVersion() {
  try {
    for (const name of ['canopy.scope-mirror', 'canopy.schedule', 'canopy.scope-content']) indexedDB.deleteDatabase(name);
    localStorage.removeItem('canopy.site');
  } catch {
    // Storage may be blocked, and then holds nothing either.
  }
}
