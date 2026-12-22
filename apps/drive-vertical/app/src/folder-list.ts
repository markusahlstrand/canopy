/**
 * `Papers, Photos/2026` → `['Papers', 'Photos/2026']`; `/` names the whole space. A comma inside a
 * name is written `\,` (and a backslash `\\`), so {@link formatFolderList} reads back losslessly.
 */
export function folderList(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) { current += text[++i]; continue; }
    if (ch === ',') { out.push(current); current = ''; continue; }
    current += ch;
  }
  out.push(current);
  return out.map(folder => folder.trim()).filter(Boolean);
}
/** The inverse of {@link folderList}: `['Tax, Private']` → `Tax\, Private`. */
export const formatFolderList = (folders: string[]) => folders.map(folder => folder.replace(/[\\,]/g, char => `\\${char}`)).join(', ');
