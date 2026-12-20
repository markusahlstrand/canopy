import type { ReadOf } from '@substrat-run/app-client';
import { shownName } from '../names';
import { treeContents, treeFolder } from '../tree-store';

type Asked = { folderId: string; limit?: number; sort?: 'name' | 'updated_at'; order?: 'asc' | 'desc'; names?: 'better' | 'original' };
/** The reads this browser's copy of the folders and files can answer. */
export const isTree = (query: ReadOf<unknown>) =>
  ['drive/get-folder', 'drive/list-folders', 'drive/list-folder'].includes(query.operation);

// A folder page asks for its folders and its files at once: one look answers both.
const looks = new Map<string, ReturnType<typeof treeContents>>();
function look(slug: string, id: string) {
  const key = JSON.stringify([slug, id]);
  const found = looks.get(key) ?? treeContents(slug, id).finally(() => looks.delete(key));
  looks.set(key, found);
  return found;
}

/** What the copy says to a read, shaped as the server's answer, or nothing where it does not know. */
export async function cached<T>(slug: string, query: ReadOf<T>, pages: number): Promise<{ data: T; hasMore: boolean } | undefined> {
  const { folderId, limit = 50, sort = 'name', order = 'asc', names } = query.input as Asked;
  if (query.operation === 'drive/get-folder') {
    const folder = await treeFolder(slug, folderId);
    // What the person may do there is never taken from a copy.
    return folder ? { data: { ...folder, canWrite: false, canManage: false } as T, hasMore: false } : undefined;
  }
  const contents = await look(slug, folderId);
  if (!contents) return;
  const keyed =
    query.operation === 'drive/list-folders'
      ? contents.folders.map((row) => ({ row, key: row.name }))
      : contents.files.map((row) => ({ row, key: sort === 'updated_at' ? row.updated_at : names ? shownName(row, names) : row.name }));
  const way = order === 'desc' ? -1 : 1;
  keyed.sort((a, b) => (a.key < b.key ? -way : a.key > b.key ? way : a.row.id < b.row.id ? -way : way));
  return { data: keyed.slice(0, limit * pages).map(({ row }) => row) as T, hasMore: keyed.length > limit * pages };
}
