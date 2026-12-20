import type { SpaceSettings } from '../../../../src/space-settings';
import { sourceLabel } from '../../source-notes';
import type { SourceRead } from '../connections/change';

/** What a space's page edits. Everything else in its settings is carried over untouched. */
export type Looks = Pick<SpaceSettings, 'name' | 'icon' | 'color'>;
const FIELDS = ['name', 'icon', 'color'] as const;

export const looksOf = (site: { name: string; icon?: string; color?: string }): Looks => ({
  name: site.name,
  icon: (site.icon ?? 'folder') as Looks['icon'],
  color: (site.color ?? '#3b82f6') as Looks['color'],
});

export const changed = (base: Looks, mine: Looks) => FIELDS.filter((key) => base[key] !== mine[key]);

/**
 * What to save, or what stands in the way. The server takes the whole settings object, so it is built
 * on what was just read: only what the person changed is theirs. Where someone else has changed one of
 * those same fields since the person began, nothing is saved until they have seen it.
 */
export function mergeLooks(base: Looks, mine: Looks, now: SpaceSettings): { settings: SpaceSettings } | { conflict: (typeof FIELDS)[number][] } {
  const mineNow = changed(base, mine);
  const conflict = mineNow.filter((key) => now[key] !== base[key] && now[key] !== mine[key]);
  if (conflict.length) return { conflict };
  return { settings: { ...now, ...Object.fromEntries(mineNow.map((key) => [key, mine[key]])) } };
}

/** The person's own edits laid over what is there now, so what they left alone is not taken for an edit. */
export function rebase(base: Looks, mine: Looks, now: Looks): Looks {
  return { ...now, ...Object.fromEntries(changed(base, mine).map((key) => [key, mine[key]])) };
}

/** What deleting a space takes away and what it leaves, in the dialog's words. `read` is unset while unknown. */
export function deleting(name: string, read?: SourceRead): string[] {
  const source = read?.source;
  const label = source && sourceLabel(source.provider);
  const waiting = read?.waiting ?? 0;
  return [
    `${name} goes away for everyone in it. Its files and their versions, folders, tasks, lists, projects, calendar, contacts and Memory facts kept in Canopy can no longer be opened, and nothing more arrives in it.`,
    'Canopy has no way to bring it back. This step closes the data off; it does not promise that it is erased.',
    'Flows stop watching this space and copying into it. A flow that used no other space can no longer run. Copies already made in other spaces stay.',
    ...(label
      ? [
          `Nothing is deleted or changed in ${label}. The files there stay.`,
          `Deleting does not disconnect ${label}, and does not remove the login Canopy saved for it.`,
          ...(waiting ? [`${waiting === 1 ? '1 file' : `${waiting} files`} still waiting to be sent to ${label} will not be sent.`] : []),
        ]
      : read
        ? []
        : ['Nothing is deleted or changed on storage the space is connected to.']),
    'Accounts you connected for yourself belong to no space, and stay.',
  ];
}
