import { selectSite, type Site } from './api';
import { confirmNavigation } from './navigation-guards';
import { nextIndex } from './folder-links';
/** Keep a usable label when an older space has no display name. */
export const spaceLabel = (site: Pick<Site, 'name' | 'slug'>): string => site.name.trim() || site.slug;
/** A portable link to a space, without a file or folder from the sender's view. */
export function spaceLink(slug: string): string {
  const url = new URL('/', window.location.origin);
  url.searchParams.set('site', slug);
  return url.toString();
}
/** A space's settings at its source, for whoever manages it. Anyone else lands in the space. */
export function spaceSourceLink(slug: string): string {
  const url = new URL(spaceLink(slug));
  url.searchParams.set('settings', 'source');
  return url.toString();
}
/** Whether the address asks for {@link spaceSourceLink}'s settings. */
export const linkedToSource = () => new URL(window.location.href).searchParams.get('settings') === 'source';
/** Settings open once: a reload, or a link copied later, must not open them again. */
export function forgetSourceLink() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('settings')) return;
  url.searchParams.delete('settings');
  window.history.replaceState(window.history.state, '', url);
}
/** Drop the destinations and invitations that belong to the space being left. */
function clearPreviousSpaceLink(url: URL) {
  for (const key of ['path', 'folder', 'file', 'view', 'claim', 'invite', 'settings']) url.searchParams.delete(key);
  url.hash = '';
}
/**
 * How the shell changes space in place: `apply` selects the space and rewrites the URL,
 * and the shell calls it once it can render the new space whole. Without a registered
 * switcher (a screen mounted on its own, a test) a space change is apply-then-reload.
 */
type SpaceSwitcher = (slug: string, apply: () => void, cancel?: () => void) => void;
let switcher: SpaceSwitcher | null = null;
/** Register the shell's in-place switcher; returns the unregister. */
export function handleSpaceSwitch(next: SpaceSwitcher): () => void {
  switcher = next;
  return () => { if (switcher === next) switcher = null; };
}

/** Hand a switch to the registered switcher, or apply it and reload. `cancel` hears a late no. */
function switchSpace(slug: string, apply: () => void, cancel?: () => void) {
  if (switcher) return switcher(slug, apply, cancel);
  apply();
  window.location.reload();
}

/** Switch only after the draft boundary; remove destinations belonging to the old space. */
export function openSpace(slug: string) {
  if (!confirmNavigation()) return false;
  switchSpace(slug, () => selectInUrl(slug));
  return true;
}

/** Select `slug` and name it in the URL, which outranks storage and is what gets shared. */
function selectInUrl(slug: string, target?: { key: 'folder' | 'file'; id: string }) {
  const url = new URL(window.location.href);
  clearPreviousSpaceLink(url);
  selectSite(slug);
  url.searchParams.set('site', slug);
  if (target) url.searchParams.set(target.key, target.id);
  // A move Back should undo; the same address is only a re-open of what is on screen.
  if (url.href !== window.location.href) window.history.pushState({ index: nextIndex() }, '', url);
}

/**
 * Follow Back or Forward into another space: the URL already holds the destination.
 * `cancel` runs if the switch is declined after this returns, while the new space loads.
 */
export function followSpace(slug: string, cancel: () => void) {
  if (!confirmNavigation()) return false;
  switchSpace(slug, () => { selectSite(slug); }, cancel);
  return true;
}

/** Follow a shared-folder grant in another space without losing the folder on reload. */
export function openSpaceFolder(slug: string, folderId: string) {
  return openInSpace(slug, 'folder', folderId);
}

/** Open a file in another space — an assistant source — behind the same draft boundary. */
export function openSpaceFile(slug: string, fileId: string) {
  return openInSpace(slug, 'file', fileId);
}

/** Open a folder or file of `slug` behind the draft boundary. */
function openInSpace(slug: string, key: 'folder' | 'file', id: string) {
  if (!confirmNavigation()) return false;
  switchSpace(slug, () => selectInUrl(slug, { key, id }));
  return true;
}
