import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '@canopy/ui';
import { fileNameFor } from '@canopy/scope-drive/spec/model';
import { renameFile, setFileName, type DriveFile } from './api';
import { betterName, betterNameSource, originalName } from './names';

/** What a pinned name may not hold: the scope takes one path segment, at most 200 characters. */
export function nameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Type a name.';
  if (/[/\\]/.test(trimmed)) return 'A name cannot contain / or \\.';
  if (trimmed === '.' || trimmed === '..') return 'Choose another name.';
  if (trimmed.length > 200) return 'Use at most 200 characters.';
  return null;
}

/**
 * A file's names, in the Details tab: the one it is shown by and where that came from, its own
 * and original names, Document AI's suggestion, and a name of the person's own to pin. Pinning
 * never renames the file — WebDAV and a connector still see its own name — so it
 * works in a connected space too.
 */
export function FileNames({ file, canWrite, canRename = false, offline = false, onNamed, onRenamed }: {
  file: DriveFile; canWrite: boolean;
  /** The space lets files be renamed: false in a connected space, whose source keeps the names. */
  canRename?: boolean;
  offline?: boolean;
  onNamed?: (file: DriveFile) => void;
  /** The file's own name changed: the listing it came from is out of date. */
  onRenamed?: (file: DriveFile) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setEditing(null); setError(null); }, [file.id]);
  // The file shown now. A save that answers after the panel moved to another file reports to no one:
  // neither its result nor its error describes the file on screen.
  const current = useRef(file.id);
  current.current = file.id;

  const shown = betterName(file);
  const source = betterNameSource(file);
  const original = originalName(file);
  const suggestion = file.suggested_name ?? null;
  const writable = canWrite && !offline;
  // The better name as a file name — with the file's extension — which a rename would give it.
  const target = fileNameFor(file);
  const renamable = writable && canRename && target !== file.name;

  const pin = async (name: string | null) => {
    if (name !== null) {
      const problem = nameProblem(name);
      if (problem) { setError(problem); return; }
    }
    const id = file.id;
    setBusy(true); setError(null);
    try {
      const got = await setFileName(id, name === null ? null : name.trim());
      if (current.current !== id) return;
      setEditing(null);
      onNamed?.(got.file);
    } catch (e) {
      if (current.current !== id) return;
      setError(e instanceof Error ? e.message || 'Could not save the name.' : String(e));
    } finally { setBusy(false); }
  };

  /** Give the file itself its better name. The scope keeps the old one as the original, and pins the new. */
  const rename = async () => {
    const id = file.id;
    setBusy(true); setError(null);
    try {
      const got = await renameFile(id, target);
      if (current.current !== id) return;
      (onRenamed ?? onNamed)?.(got);
    } catch (e) {
      if (current.current !== id) return;
      setError(e instanceof Error ? e.message || 'Could not rename the file.' : String(e));
    } finally { setBusy(false); }
  };

  return (
    <section aria-label="Name" className="mb-5 space-y-2 text-sm">
      <h3 className="text-sm font-medium">Name</h3>
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words font-medium">{shown}</p>
          <p className="text-xs text-muted-foreground">
            {source === 'person' ? 'Set by a person; Document AI leaves it.' : source === 'ai' ? 'Suggested by Document AI.' : 'The file\'s own name.'}
          </p>
        </div>
        {writable && editing === null ? (
          <div className="flex shrink-0 gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(shown)}>Set name…</Button>
            {file.pinned_name ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void pin(null)}>Clear</Button> : null}
          </div>
        ) : null}
      </div>
      {editing !== null ? (
        <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void pin(editing); }}>
          <Input autoFocus aria-label="Name to show" className="h-8" maxLength={200} value={editing} disabled={busy}
            onChange={(event) => setEditing(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); setError(null); } }} />
          <Button type="submit" size="sm" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(null); setError(null); }}>Cancel</Button>
        </form>
      ) : null}
      {suggestion && file.pinned_name && suggestion !== file.pinned_name ? (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 break-words">Document AI suggests: <span className="text-foreground">{suggestion}</span></span>
          {writable ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void pin(null)}>Use it</Button> : null}
        </div>
      ) : null}
      {source === 'ai' && writable && editing === null ? (
        <p className="text-xs text-muted-foreground">
          <button type="button" className="underline" disabled={busy} onClick={() => void pin(suggestion!)}>Keep this name</button>
          {' '}so a later suggestion does not replace it, or{' '}
          <button type="button" className="underline" disabled={busy} onClick={() => void pin(file.name)}>keep the file's own name</button>.
        </p>
      ) : null}
      {renamable && editing === null ? (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 break-words">Downloads are saved as {target}. The file itself is still called {file.name}.</span>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void rename()}>Rename file to this</Button>
        </div>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        {file.name !== shown ? <><dt className="text-muted-foreground">File name</dt><dd className="break-words">{file.name}</dd></> : null}
        {original !== file.name ? <><dt className="text-muted-foreground">Original name</dt><dd className="break-words">{original}</dd></> : null}
      </dl>
    </section>
  );
}
