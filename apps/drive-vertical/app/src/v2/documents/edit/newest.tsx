import { lazy, useEffect, useRef, useState } from 'react';
import { fetched } from '../../../updated';
import type { File, FileVersion } from '../../api.generated';
import type { Space } from '../../data';
import { useTextDraft } from '../drafts';
import { Preview } from '../preview';
import { Guarded } from '../viewers';
import type { Saving } from '../viewers/types';
import { isText, setEditing, useEditing, useMayEdit } from './state';

const TextEditor = lazy(fetched(() => import('./editor')));

/**
 * The newest version of a document: shown, or open for writing. Neither lets go of what a person is changing when
 * a newer version arrives, and a viewer that saved is not started over by its own save.
 */
export function Newest({ space, file, version, canWrite, mark, onStay }: { space: Space; file: File; version: FileVersion; canWrite: boolean; mark?: string; /** Something is being changed here, or was saved: keep to the newest version. */ onStay?: () => void }) {
  const editing = useEditing(space, file.id);
  const [draft] = useTextDraft(space, file.id);
  const may = useMayEdit(space, file, version, canWrite, isText);
  const [changing, setChanging] = useState(false);
  // Every version saved here: news of one may come after the next was saved.
  const saved = useRef(new Set<string>());
  const kept = useRef({ key: version.id, version });
  // One that is changed in its viewer stays until it is saved or given up.
  if (version.id !== kept.current.version.id && !changing) kept.current = { key: saved.current.has(version.id) ? kept.current.key : version.id, version };
  const writing = editing || !!draft;
  // Text that was left unsaved is opened again where it was.
  useEffect(() => {
    if (draft) setEditing(space, file.id, true);
  }, []);
  // Left without a word written, it opens as a document the next time.
  useEffect(() => () => setEditing(space, file.id, false), [space, file.id]);
  if (writing)
    return (
      <div className="panel preview editing" data-viewer="editor">
        <Guarded url={file.id}>
          <TextEditor
            space={space}
            file={file}
            version={version}
            onClose={() => {
              setEditing(space, file.id, false);
              onStay?.();
            }}
          />
        </Guarded>
      </div>
    );
  const saving: Saving | 'asking' | undefined =
    may === undefined
      ? 'asking'
      : may || changing
        ? {
            changing: (now) => {
              setChanging(now);
              if (now) onStay?.();
            },
            saved: (id) => {
              saved.current.add(id);
            },
          }
        : undefined;
  return <Preview key={kept.current.key} space={space} file={file} version={kept.current.version} mark={mark} saving={saving} />;
}
