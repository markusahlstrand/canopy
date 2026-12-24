import type { Space } from '../data';
import { ROOT_FOLDER_ID as root } from '../../api';
export const base = '/documents';
export const url = (s: Space, kind = 'folder', id = root) =>
  base + '?' + new URLSearchParams({ space: s.site.slug, [kind]: id });
/** The top of a space in one of its views, or down in it: one value for each level gone into. */
export const viewHref = (s: Space, view: string, at: readonly string[] = []) =>
  base + '?' + new URLSearchParams([['space', s.site.slug], ['view', view], ...at.map((value) => ['at', value])]);
