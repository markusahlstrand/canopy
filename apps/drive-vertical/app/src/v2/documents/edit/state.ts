import { useSyncExternalStore } from 'react';
import { isSealed } from '@canopy/scope-drive/spec/model';
import { editableTextMime } from '../../../../../src/editable-text';
import { TEXT_EDIT_LIMIT } from '../../../api';
import type { File, FileVersion } from '../../api.generated';
import { reads, useRead, type Space } from '../../data';
import { abilities } from '../abilities';

type Version = { source: string; mime: string; size?: number | null };
/** Is it text a viewer may save? One locked with a password is, by the viewer that locked it. A character takes four bytes at most, so a larger file is never text. */
export const isText = (file: { name: string }, version: Version | null | undefined) =>
  version?.source === 'blob' && editableTextMime(version.mime, file.name) && (version.size ?? 0) <= TEXT_EDIT_LIMIT * 4;
/** Is it text that can be written here? */
export const isEditable = (file: { name: string }, version: Version | null | undefined) => !isSealed(file.name, version?.mime) && isText(file, version);

/** The same, and the person and the space's source allow it. Nothing until the source has said. */
export function useMayEdit(space: Space, file: File, version: FileVersion | null, canWrite: boolean, takes = isEditable) {
  const source = useRead(space, reads.getSource());
  if (!canWrite || !takes(file, version)) return false;
  if (!source.data && !source.error) return undefined;
  return abilities({ known: !source.error && !!source.data, canWrite, connection: source.data?.source ?? null }).edit;
}

/** What is changed in a viewer of one's own is known to its frame only. */
export const mayDiscard = () => !document.querySelector('.viewer.own[data-changed]') || window.confirm('Discard what you have changed and not saved?');

// The documents whose text is open for writing. Asked for in the header, and shown where the preview is.
const open = new Set<string>();
const hearing = new Set<() => void>();
const keyOf = (space: Space, id: string) => space.site.slug + ' ' + id;
export function setEditing(space: Space, id: string, on: boolean) {
  const key = keyOf(space, id);
  if (open.has(key) === on) return;
  if (on) open.add(key);
  else open.delete(key);
  hearing.forEach((tell) => tell());
}
export const useEditing = (space: Space, id: string) =>
  useSyncExternalStore(
    (tell) => {
      hearing.add(tell);
      return () => hearing.delete(tell);
    },
    () => open.has(keyOf(space, id)),
  );
