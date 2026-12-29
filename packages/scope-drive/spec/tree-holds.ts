/**
 * What a copy of a space's folders and files should hold, as one short value (#514).
 *
 * The space works it out over the ids of every folder and live file the caller may see, the rows
 * `drive/list-tree` gives them, and says it on the last page of `drive/changes`. The browser works
 * it out over the ids its copy holds. When the two differ, the copy holds something the person may
 * no longer see, or lacks something they now may, and it is read again from the start.
 *
 * Only ids go in, and only ones the caller may see, so the value says nothing the caller could not
 * read: not whether anything is hidden from them, nor what, nor how much. A folder they never saw
 * becoming one only owners see leaves it as it was.
 *
 * Shared by the space and the browser, so both count the same way. Both hosts provide Web Crypto.
 */
const web = globalThis as unknown as {
  crypto: { subtle: { digest(algorithm: string, bytes: Uint8Array): Promise<ArrayBuffer> } };
  TextEncoder: new () => { encode(source: string): Uint8Array };
};

/** Ids in the order JavaScript sorts text, the same on both sides whatever order they were read in. */
const ordered = (ids: Iterable<string>) => [...ids].sort();

export async function treeHolds(folderIds: Iterable<string>, fileIds: Iterable<string>): Promise<string> {
  const text = JSON.stringify([ordered(folderIds), ordered(fileIds)]);
  const digest = await web.crypto.subtle.digest('SHA-256', new web.TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
