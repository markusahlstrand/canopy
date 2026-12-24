import { useEffect, useRef, useState } from 'react';
import type { EditorView } from '@codemirror/view';
import { fileBodyAsText, TEXT_EDIT_LIMIT } from '../../../api';
import type { File, FileVersion } from '../../api.generated';
import type { Space } from '../../data';
import { Confirm, Loading } from '../../ui';
import { useTextDraft } from '../drafts';
import { Segments } from '../segments';
import { PlainText } from '../viewers/basic';
import { Formatted } from '../viewers/markdown';
import { CodeEditor, isMarkdown } from './code';
import { ConflictNotice } from './conflict';
import { useSaveText } from './save';
import './edit.css';

type Props = { space: Space; file: File; /** The newest one known. */ version: FileVersion; onClose: () => void };
/** What the text on screen was made from. */
type Base = { id: string; text: string };

/** A file's text, open for writing. What is typed outlives this: it is kept with the other drafts until saved or discarded. */
export default function TextEditor(props: Props) {
  const { space, file, version, onClose } = props;
  const [draft] = useTextDraft(space, file.id);
  const [start, begin] = useState<Base & { body: string } | undefined>(draft && { id: draft.base, text: draft.was, body: draft.body });
  const [error, fail] = useState('');
  const [turn, again] = useState(0);
  useEffect(() => {
    if (start) return;
    let live = true;
    fail('');
    void fileBodyAsText(file.id, version.id, space.site.slug).then(
      ({ text, truncated }) => {
        if (!live) return;
        if (truncated || text.length > TEXT_EDIT_LIMIT) fail(`This file has more than the ${TEXT_EDIT_LIMIT.toLocaleString()} characters that can be edited here.`);
        else begin({ id: version.id, text, body: text });
      },
      (e) => live && fail(e instanceof Error && e.message ? e.message : 'Could not read this file.'),
    );
    return () => {
      live = false;
    };
  }, [turn]);
  if (error)
    return (
      <div className="edit-error" role="alert">
        <p>{error}</p>
        <wa-button size="small" appearance="outlined" onClick={() => again(turn + 1)}>
          Try again
        </wa-button>
        <wa-button size="small" appearance="plain" onClick={onClose}>
          Back to the document
        </wa-button>
      </div>
    );
  if (!start) return <Loading as="fill">Loading text…</Loading>;
  return <Writing {...props} start={start} />;
}

const later = (a: string, b: string) => a > b;

function Writing({ space, file, version, start, onClose }: Props & { start: Base & { body: string } }) {
  const [, setDraft] = useTextDraft(space, file.id);
  const saving = useSaveText(space, file.id);
  const [base, setBase] = useState<Base>(start);
  const [dirty, setDirty] = useState(start.body !== start.text);
  const [said, say] = useState('');
  const [way, pick] = useState<'Write' | 'Formatted' | 'Newer version'>('Write');
  const [asking, ask] = useState(false);
  /** Saved, and to be closed once the document on screen is the one that was saved. */
  const [leaving, leave] = useState('');
  const view = useRef<EditorView | null>(null);
  const text = () => view.current?.state.sliceDoc() ?? start.body;

  // Read by what runs later than the drawing it was made in.
  const now = useRef({ base, dirty });
  now.current = { base, dirty };
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef<(() => string) | undefined>(undefined);
  const note = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const read = latest.current;
    latest.current = undefined;
    if (!read) return;
    const body = read();
    const { base } = now.current;
    const changed = body !== base.text;
    setDirty(changed);
    setDraft(changed ? { body, base: base.id, was: base.text } : undefined);
  };
  const changed = (read: () => string) => {
    latest.current = read;
    say('');
    // The first change at once, so that leaving is warned about. The rest when the keys rest: the text may be long.
    if (!now.current.dirty) note();
    else if (!timer.current) timer.current = setTimeout(note, 250);
  };
  useEffect(() => () => note(), []);

  const save = async (close: boolean, over?: string) => {
    if (leaving) return;
    note();
    const body = over === undefined ? text() : saving.conflict!.mine;
    if (body === now.current.base.text) return void (close && onClose());
    const id = await saving.save(body, over ?? now.current.base.id);
    if (!id) return;
    const next = { id, text: body };
    now.current = { base: next, dirty: true };
    setBase(next);
    pick('Write');
    // More may have been typed while it was sent.
    latest.current = text;
    note();
    const all = text() === body;
    say(all ? 'Saved' : '');
    if (close && all) leave(id);
  };
  useEffect(() => {
    if (!leaving) return;
    if (!later(leaving, version.id)) return onClose();
    // The save is certain; the reading of it may be slow.
    const enough = setTimeout(onClose, 4000);
    return () => clearTimeout(enough);
  }, [leaving, version.id]);
  const discard = () => {
    latest.current = undefined;
    clearTimeout(timer.current);
    setDraft(undefined);
    onClose();
  };
  const formatted = isMarkdown(file.name, version.mime);
  const ways = ['Write', ...(formatted ? ['Formatted' as const] : []), ...(saving.conflict?.text != null ? ['Newer version' as const] : [])] as const;
  const shown = (ways as readonly string[]).includes(way) ? way : 'Write';
  const busy = saving.busy || !!leaving;
  const state = busy ? 'Saving…' : saving.conflict ? '' : dirty ? 'Not saved' : said;
  return (
    <div className="text-edit" aria-busy={busy}>
      <div className="edit-bar">
        {ways.length > 1 && <Segments of={ways} on={shown} onPick={pick} label="Show" />}
        <span className="edit-state" role="status" data-state={dirty && !busy ? 'unsaved' : undefined}>
          {state}
        </span>
        <wa-button size="small" appearance="plain" disabled={busy} onClick={() => (dirty ? ask(true) : onClose())}>
          {dirty ? 'Cancel' : 'Close'}
        </wa-button>
        <wa-button size="small" variant="brand" disabled={busy || !dirty || !!saving.conflict} title="Save and close. ⌘S or Ctrl+S saves and stays here." onClick={() => void save(true)}>
          Save
        </wa-button>
      </div>
      {saving.error && (
        <p className="edit-trouble" role="alert">
          {saving.error} Your text is still here.
        </p>
      )}
      {saving.conflict ? (
        <ConflictNotice conflict={saving.conflict} busy={busy} onMine={() => void save(true, saving.conflict!.theirs.id)} onTheirs={() => ask(true)} />
      ) : (
        !busy && later(version.id, base.id) && <p className="edit-trouble">A newer version was saved while you had this open. If you save, you are asked which one to keep on top.</p>
      )}
      <div hidden={shown !== 'Write'}>
        <CodeEditor name={file.name} mime={version.mime} start={start.body} label={'Text of ' + file.name} view={view} onChange={changed} onSave={() => void (saving.conflict ? undefined : save(false))} />
      </div>
      {shown === 'Formatted' && <Formatted text={text()} />}
      {shown === 'Newer version' && <PlainText text={saving.conflict!.text!} />}
      {asking && (
        <Confirm title="Discard your changes?" confirm="Discard" onClose={() => ask(false)} onConfirm={discard}>
          <p>What you have written since the last save will be lost.</p>
        </Confirm>
      )}
    </div>
  );
}
