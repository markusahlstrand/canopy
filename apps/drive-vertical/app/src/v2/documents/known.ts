import type { Space } from '../data';

type Known = { name: string; parent_id: string | null };
const seen = new WeakMap<Space, Map<string, Known>>();

/** Folders that have been on screen, so the way to one is drawn before it is read again. A read always wins. */
export function remember(space: Space, folders: { id: string; name: string; parent_id?: string | null }[]) {
  const known = seen.get(space) ?? new Map<string, Known>();
  seen.set(space, known);
  for (const { id, name, parent_id = null } of folders) known.set(id, { name, parent_id });
}
export const recall = (space: Space, id: string) => seen.get(space)?.get(id);
