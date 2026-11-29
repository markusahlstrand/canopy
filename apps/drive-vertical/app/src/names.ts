/**
 * Which name a file is shown by. A file keeps its own `name` — what WebDAV, a connector and a
 * download see — and may carry better ones beside it (`drive/set-file-name`): Document AI's
 * suggestion, and a name a person pinned, which wins. `original_name` is the name before a
 * person first renamed it.
 *
 * The view switches between the better name and the original, per browser
 * (`view-preferences.ts`); nothing about it is stored on the file.
 */
import { createContext, useContext } from 'react';

export type NameMode = 'better' | 'original';

/** The view's choice, read by the tables. Better names unless the person asked for originals. */
export const NameModeContext = createContext<NameMode>('better');
export const useNameMode = () => useContext(NameModeContext);

/** The names a file row carries; all but `name` are absent on rows cached before names existed. */
export interface NamedFile {
  name: string;
  suggested_name?: string | null;
  pinned_name?: string | null;
  original_name?: string | null;
}

/** A person's pin, else Document AI's suggestion, else the file's own name. */
export const betterName = (file: NamedFile): string => file.pinned_name ?? file.suggested_name ?? file.name;
/** The name the file arrived with. */
export const originalName = (file: NamedFile): string => file.original_name ?? file.name;
export const shownName = (file: NamedFile, mode: NameMode): string => (mode === 'original' ? originalName(file) : betterName(file));
/** Where the better name comes from: a person's pin, Document AI, or neither (it is the file's own). */
export const betterNameSource = (file: NamedFile): 'person' | 'ai' | null =>
  file.pinned_name ? 'person' : file.suggested_name ? 'ai' : null;

/** What a name cell says about the other names, for its tooltip — empty when there is only one. */
export function nameHint(file: { name: string; betterName?: string; originalName?: string; betterNameSource?: 'person' | 'ai' | null }, mode: NameMode): string {
  const better = file.betterName ?? file.name;
  const original = file.originalName ?? file.name;
  const lines: string[] = [];
  if (mode === 'better') {
    if (file.betterNameSource === 'ai' && better !== file.name) lines.push('Name suggested by Document AI');
    if (original !== better) lines.push(`Original name: ${original}`);
  } else if (better !== original) lines.push(`Better name: ${better}`);
  if (file.name !== better && file.name !== original) lines.push(`File name: ${file.name}`);
  return lines.join('\n');
}
