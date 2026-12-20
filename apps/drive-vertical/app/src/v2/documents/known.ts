import type { Space } from '../data';

type Known = { name: string; parent_id: string | null };
const seen = new WeakMap<Space, { names: Map<string, Known>; losses: number }>();

/** Folders that have been on screen, so the way to one is drawn before it is read again. A read always wins. */
export function remember(space: Space, folders: { id: string; name: string; parent_id?: string | null }[]) {
  const known = kept(space) ?? { names: new Map<string, Known>(), losses: space.losses };
  seen.set(space, known);
  for (const { id, name, parent_id = null } of folders) known.names.set(id, { name, parent_id });
}
/** None from before the space was lost to this person. */
const kept = (space: Space) => {
  const known = seen.get(space);
  return known?.losses === space.losses ? known : undefined;
};
export const recall = (space: Space, id: string) => kept(space)?.names.get(id);
