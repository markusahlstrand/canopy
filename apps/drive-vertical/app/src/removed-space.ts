/** A deleted space, told to the other tabs of this browser. */
const CHANNEL = 'canopy-space-removed';
// One object to say and to hear: a channel never delivers to the one that posted, so a tab is not told its own news.
let shared: BroadcastChannel | undefined;
const channel = () => (typeof BroadcastChannel === 'undefined' ? null : (shared ??= new BroadcastChannel(CHANNEL)));

export const announceRemoved = (slug: string) => channel()?.postMessage(slug);
export function onSpaceRemoved(listener: (slug: string) => void): () => void {
  const heard = ({ data }: MessageEvent<string>) => listener(data);
  channel()?.addEventListener('message', heard);
  return () => channel()?.removeEventListener('message', heard);
}
