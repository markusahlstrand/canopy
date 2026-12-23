import type { Space } from '../data';
import { ROOT_FOLDER_ID as root } from '../../api';
export const base = '/documents';
export const url = (s: Space, kind = 'folder', id = root) =>
  base + '?' + new URLSearchParams({ space: s.site.slug, [kind]: id });
