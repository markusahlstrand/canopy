import type { File } from '../api.generated';
import { shownName, type NameMode } from '../../names';

/** What a folder's list can be ordered by. Folders come first and by name: they have no size or date of change. */
export type SortKey = 'name' | 'updated_at' | 'size';
export type Sort = { key: SortKey; order: 'asc' | 'desc' };
/** A file as a folder lists it. One still on its way has no size yet. */
export type Listed = File & { size?: number | null; mime?: string | null; added_by?: string | null; added_by_label?: string | null };

export const SORTS = {
  name: { label: 'Name', first: 'asc', asc: 'A to Z', desc: 'Z to A' },
  updated_at: { label: 'Date modified', first: 'desc', asc: 'Oldest first', desc: 'Newest first' },
  size: { label: 'Size', first: 'desc', asc: 'Smallest first', desc: 'Largest first' },
} as const satisfies Record<SortKey, { label: string; first: Sort['order']; asc: string; desc: string }>;

/** How the server is asked for it: a size is no column of the file, so it has a word of its own. */
export const asked = ({ key, order }: Sort) => (key === 'size' ? { by: key, order } : { sort: key, order });
/** The same, read back from a question. */
export const askedFor = (input: Record<string, unknown>): Sort => ({
  key: input.by === 'size' ? 'size' : input.sort === 'updated_at' ? 'updated_at' : 'name',
  order: input.order === 'desc' ? 'desc' : 'asc',
});
/** Folders follow the name's direction, and are A to Z in any other order. */
export const folderOrder = (sort: Sort) => (sort.key === 'name' ? sort.order : 'asc');

export const compareText = (a = '', b = '') => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
const compare: Record<SortKey, (a: Listed, b: Listed, names: NameMode) => number> = {
  name: (a, b, names) => compareText(shownName(a, names), shownName(b, names)),
  updated_at: (a, b) => compareText(a.updated_at, b.updated_at),
  size: (a, b) => (a.size ?? -1) - (b.size ?? -1),
};
export const sorted = (files: Listed[], sort: Sort, names: NameMode) =>
  files.sort((a, b) => (sort.order === 'asc' ? 1 : -1) * compare[sort.key](a, b, names));

const KEY = 'canopy.v2.documents.sort';
const usual: Sort = { key: 'name', order: 'asc' };
/** The order chosen last on this device. */
export function readSort(): Sort {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Sort> | null;
    return value?.key && Object.hasOwn(SORTS, value.key) ? { key: value.key, order: value.order === 'desc' ? 'desc' : 'asc' } : usual;
  } catch {
    return usual;
  }
}
export function saveSort(sort: Sort) {
  try {
    localStorage.setItem(KEY, JSON.stringify(sort));
  } catch {
    /* Sorting works without it. */
  }
}
