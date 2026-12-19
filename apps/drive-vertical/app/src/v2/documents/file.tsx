import { Identifier } from '../memory/identifier';
import { Corrections, EditFact, SourceActions, type Receipt } from '../memory/corrections';
import { dateLabel, label } from '../memory/evidence';
import { keptEarlier, predicateById } from '@canopy/scope-drive/spec/model';
import { DocumentReadings } from '../../document-readings';
import { Access } from './access';
import { SourceNote } from './source';
import { Actions } from './actions';
import { abilities } from './abilities';
import { ChangeStatus, useChanges } from './changes';
import { timestamp } from './display';
import { createContext, useContext, useRef, useState } from 'react';
import { getSpaceSettings, versionContentUrl } from '../../api';
import { fileLink } from '../../file-links';
import { elsewhere } from '../../version-content';
import { reads, useRead, type Space } from '../data';
import type { DriveClient } from '../api.generated';
import { useFileDraft, useKept } from './drafts';
import { Loading, ReadError } from '../ui';
import { Pages } from './pages';
import { Preview } from './preview';
import { useWrite } from './write';

export type Props = { space: Space } & Awaited<ReturnType<DriveClient['getFile']>>;
type Details = Awaited<ReturnType<DriveClient['fileDetails']>>;

/** True where a section has a tab to itself, as in the document panel, and so starts opened. */
export const SectionsOpen = createContext(false);

function Metadata({ space, file, details, canWrite }: Props & { details: Details }) {
  const { run, busy, status } = useWrite(space);
  const [edit, set] = useFileDraft(space, file.id, 'details');
  const [categories, choices] = useState<Awaited<ReturnType<typeof getSpaceSettings>>['categories']>();
  const [category, choose] = useState(details.category?.id ?? '');
  const [pin, name] = useFileDraft(space, file.id, 'pin');
  const fileId = file.id;

  const save = () => {
    if (!edit) return;
    const input = {
      fileId,
      expectedRevision: edit.revision,
      description: edit.description,
      labels: edit.labels
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    };
    void run(
      input,
      (c) => c.updateFileDetails(input),
      () => set(undefined),
    );
  };
  const writable = canWrite && details.canWrite;
  return (
    <div className="editor">
      {status}
      {edit && writable ? (
        <>
          <label>
            Description
            <textarea
              disabled={busy}
              value={edit.description}
              onChange={(e) => set({ ...edit, description: e.target.value })}
            />
          </label>
          <label>
            Labels, one per line
            <textarea disabled={busy} value={edit.labels} onChange={(e) => set({ ...edit, labels: e.target.value })} />
          </label>
          {details.revision !== edit.revision && (
            <p role="alert">Changed elsewhere. Cancel to load the latest details.</p>
          )}
          <div>
            <wa-button disabled={busy || details.revision !== edit.revision} onClick={save}>
              Save details
            </wa-button>{' '}
            <wa-button disabled={busy} onClick={() => set(undefined)}>
              Cancel
            </wa-button>
          </div>
        </>
      ) : (
        <>
          <p>{details.description || 'No description'}</p>
          <small>{details.labels.join(' · ') || 'No labels'}</small>
          {writable && (
            <wa-button
              onClick={() =>
                set({ description: details.description, labels: details.labels.join('\n'), revision: details.revision })
              }
            >
              Edit details
            </wa-button>
          )}
        </>
      )}
      <div className="tools">
        Category · {details.category?.id || 'None'} {details.category?.id && details.category.source === 'ai' && '(AI)'}
        {writable &&
          (!categories ? (
            <wa-button
              disabled={busy}
              onClick={() =>
                run('categories', async () => choices((await getSpaceSettings(space.site.slug)).categories ?? []))
              }
            >
              Change category
            </wa-button>
          ) : (
            <>
              <select aria-label="Category" disabled={busy} value={category} onChange={(e) => choose(e.target.value)}>
                <option value="">None</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <wa-button
                disabled={busy}
                onClick={() =>
                  run(
                    ['category', category],
                    (c) => c.setFileCategory({ fileId, category: category || null }),
                    () => choices(undefined),
                  )
                }
              >
                Save category
              </wa-button>
            </>
          ))}
      </div>
      {writable && (
        <div className="tools">
          {pin === undefined ? (
            <wa-button onClick={() => name(file.pinned_name ?? file.suggested_name ?? file.name)}>
              Pin display name
            </wa-button>
          ) : (
            <>
              <input
                aria-label="Display name"
                value={pin}
                maxLength={200}
                disabled={busy}
                onChange={(e) => name(e.target.value)}
              />
              <wa-button
                disabled={!pin.trim() || busy}
                onClick={() =>
                  run(
                    ['pin', pin],
                    (c) => c.setFileName({ fileId, name: pin.trim() }),
                    () => name(undefined),
                  )
                }
              >
                Pin
              </wa-button>
              <wa-button onClick={() => name(undefined)}>Cancel</wa-button>
            </>
          )}
          {file.pinned_name && (
            <wa-button
              disabled={busy}
              onClick={() =>
                run(
                  'unpin',
                  (c) => c.setFileName({ fileId, name: null }),
                  () => name(undefined),
                )
              }
            >
              Remove pin
            </wa-button>
          )}
        </div>
      )}
    </div>
  );
}
export function Comments({ space, file }: Props) {
  const opened = useContext(SectionsOpen);
  const { run, busy, status } = useWrite(space);
  const [draft, set] = useFileDraft(space, file.id, 'comment');
  const fileId = file.id;
  const body = draft?.body ?? '';
  const posting = useRef(false);
  const pending = busy || !!draft?.pending;
  async function post() {
    if (!draft || !body.trim() || pending || posting.current) return;
    posting.current = true;
    set({ ...draft, pending: true, error: undefined });
    try {
      await space.client(draft.key).addComment({ fileId, body: body.trim() });
      space.saved();
      set(undefined);
    } catch (error) {
      set({
        ...draft,
        pending: false,
        error: (error instanceof Error && error.message) || 'Comment failed. Try again.',
      });
    } finally {
      posting.current = false;
      space.refresh();
    }
  }
  return (
    <details className="panel" open={opened || undefined}>
      <summary>Comments</summary>
      <Pages space={space} label="comments" query={reads.listComments({ fileId, limit: 30, order: 'asc' })}>
        {(comment) => (
          <div key={comment.id} className="row">
            <div className="grow">
              <small>
                {comment.authorLabel} · {timestamp(comment.created_at)}
              </small>
              {comment.body}
            </div>
            {comment.canDelete && (
              <wa-button
                disabled={pending}
                onClick={() =>
                  window.confirm('Delete this comment?') &&
                  run(comment.id, (c) => c.deleteComment({ fileId, commentId: comment.id }))
                }
              >
                Delete
              </wa-button>
            )}
          </div>
        )}
      </Pages>
      {status}
      {draft?.error && (
        <p role="alert">
          {space.site.name} · {draft.error}
        </p>
      )}
      {draft?.pending && <p role="status">Posting comment…</p>}
      <div className="editor">
        <textarea
          aria-label="New comment"
          disabled={pending}
          value={body}
          onChange={(e) => set(e.target.value ? { body: e.target.value, key: crypto.randomUUID() } : undefined)}
        />
        <wa-button disabled={pending || !body.trim()} onClick={post}>
          Post comment
        </wa-button>
      </div>
    </details>
  );
}
export function Related({ space, file, canWrite }: Props) {
  const opened = useContext(SectionsOpen);
  const fileId = file.id;
  const links = useRead(space, reads.fileTasks({ fileId }));
  const { run, status, busy } = useWrite(space);
  const [choose, set] = useState(false);
  const writable = canWrite && links.data?.canWrite;
  return (
    <>
      <details className="panel" open={opened || undefined}>
        <summary>Linked tasks</summary>
        <ReadError space={space} name="Linked tasks" error={links.error} />
        {!links.data && links.loading && <Loading as="rows" rows={2}>Loading linked tasks…</Loading>}
        {links.data?.tasks.map((t) => (
          <div key={t.linkId} className="row">
            <span className="grow">
              {t.title}
              <small>
                {t.status} {t.due}
              </small>
            </span>
            {writable && (
              <wa-button
                disabled={busy}
                onClick={() => run(t.linkId, (c) => c.unlinkTask({ taskId: t.id, linkId: t.linkId }))}
              >
                Unlink
              </wa-button>
            )}
          </div>
        ))}
        {links.data && !links.data.tasks.length && <p>No linked tasks</p>}
        {writable && <wa-button onClick={() => set(!choose)}>{choose ? 'Close' : 'Link a task'}</wa-button>}
        {choose && writable && (
          <TaskPicker
            space={space}
            linked={links.data!.tasks.map((t) => t.id)}
            busy={busy}
            link={(ref) =>
              run(
                ['link', ref],
                (c) => c.linkTask({ taskId: ref, ref: fileId }),
                () => set(false),
              )
            }
          />
        )}
        {status}
      </details>
    </>
  );
}
function TaskPicker({
  space,
  linked,
  busy,
  link,
}: {
  space: Space;
  linked: string[];
  busy: boolean;
  link: (id: string) => void;
}) {
  const { data, error } = useRead(space, reads.listTasks({ show: 'open' }));
  const [term, set] = useState('');
  return (
    <div className="editor">
      <ReadError space={space} name="Tasks" error={error} />
      <input aria-label="Find task" value={term} onChange={(e) => set(e.target.value)} />
      {data?.canWrite &&
        data.tasks
          .filter((t) => !linked.includes(t.id) && t.title.toLowerCase().includes(term.toLowerCase()))
          .slice(0, 20)
          .map((t) => (
            <wa-button disabled={busy} key={t.id} onClick={() => link(t.id)}>
              {t.title}
            </wa-button>
          ))}
    </div>
  );
}
/** Who may do what here, where the file comes from, and what can be done with it. */
export function FileIntro({ space, file, canWrite }: Props) {
  const fileId = file.id;
  const details = useRead(space, reads.fileDetails({ fileId }));
  const source = useRead(space, reads.getSource());
  const connection = source.data?.source ?? null;
  const can = abilities({ known: !source.error && !!source.data, canWrite, connection });
  const changes = useChanges(space, !!connection);
  return (
    <>
      <div className="tools">
        <small>
          {space.site.name} · {canWrite ? 'Can edit' : 'Read only'}
        </small>
        <a href={fileLink(fileId, space.site.slug)}>Plugins and text editing in v1</a>
      </div>
      <SourceNote
        space={space}
        fileId={fileId}
        info={source.data}
        writable={canWrite && !!details.data?.canWrite && !source.error && !details.error}
        send={details.data?.send}
      />
      <ReadError name="Source" space={space} error={source.error} />
      {connection && <ChangeStatus space={space} changes={changes} can={can} only={fileId} />}
      <Actions item={file} space={space} can={can} busy={changes.busy(fileId)} />
    </>
  );
}

export function FileReadings({ space, file, version }: Props) {
  const graph = useRead(space, reads.fileGraph({ fileId: file.id }));
  if (graph.error || !version) return null;
  return (
    <DocumentReadings
      className="panel editor"
      readings={graph.data?.readings?.filter((r) => r.versionId === version.id) ?? []}
    />
  );
}

/** Description, labels, category and the shown name. */
export function FileInfo(props: Props) {
  const { space, file } = props;
  const opened = useContext(SectionsOpen);
  const details = useRead(space, reads.fileDetails({ fileId: file.id }));
  return (
    <>
      <ReadError space={space} name="Details" error={details.error} />
      <details className="panel" open={opened || undefined}>
        <summary>Details</summary>
        {!details.data && details.loading && <Loading as="rows" rows={2}>Loading details…</Loading>}
        {details.data && <Metadata {...props} details={details.data} />}
      </details>
    </>
  );
}

export function FileVersions({ space, file, version, canWrite }: Props) {
  const fileId = file.id;
  const opened = useContext(SectionsOpen);
  const source = useRead(space, reads.getSource());
  const { run, busy, status } = useWrite(space);
  return (
    <details className="panel" open={opened || undefined}>
      <summary>Versions</summary>
      {status}
      <Pages space={space} label="versions" query={reads.fileVersions({ fileId, limit: 20, order: 'desc' })}>
        {(v) => (
          <div key={v.id} className="row tools">
            <div className="grow">
              {v.id === version?.id ? 'Current · ' : ''}
              {timestamp(v.created_at)}
              <small>
                {v.created_by} · {v.size} bytes {v.keep ? ' · Kept' : ''}
              </small>
              {elsewhere(v.source) && <small>{elsewhere(v.source)}</small>}
            </div>
            {v.source === 'blob' && v.blob_ref && (
              <>
                <a href={versionContentUrl(fileId, v.id, space.site.slug)} download={file.name}>
                  Download
                </a>
                {canWrite && source.data?.source === null && v.id !== version?.id && (
                  <wa-button
                    disabled={busy}
                    onClick={() =>
                      window.confirm('Restore this version of ' + file.name + ' in ' + space.site.name + '?') &&
                      run(['restore', v.id], (c) => c.restoreVersion({ fileId, versionId: v.id }))
                    }
                  >
                    Restore
                  </wa-button>
                )}
              </>
            )}
            {canWrite && (v.source === 'blob' || !!v.keep) && (
              <wa-button
                disabled={busy}
                onClick={() =>
                  run(['keep', v.id, !v.keep], (c) => c.keepVersion({ fileId, versionId: v.id, keep: !v.keep }))
                }
              >
                {v.keep ? 'Stop keeping' : 'Keep'}
              </wa-button>
            )}
          </div>
        )}
      </Pages>
    </details>
  );
}

/** What was read from the document as facts, with the ways to correct them. */
export function FileFacts({ space, file, version, canWrite }: Props) {
  const fileId = file.id;
  const opened = useContext(SectionsOpen);
  const graph = useRead(space, reads.fileGraph({ fileId }));
  const [adding, add] = useState<{ fileId: string; versionId: string }>();
  const editable = canWrite && graph.data?.canWrite && !graph.error && version;
  const receipts = useKept<Receipt>(space, fileId);
  return (
    <details className="panel" open={opened || undefined}>
      <summary>Facts from this document</summary>
      <Corrections key={fileId} held={receipts}>
        <ReadError space={space} name="Graph" error={graph.error} />
        {adding && adding.fileId === fileId ? (
          <EditFact
            space={space}
            {...adding}
            stale={!editable || adding.versionId !== editable.id}
            close={() => add(undefined)}
          />
        ) : (
          editable && (
            <div className="fact-actions">
              <wa-button
                size="small"
                appearance="outlined"
                onClick={() => add({ fileId, versionId: editable.id })}
              >
                Add a fact
              </wa-button>
            </div>
          )
        )}
        {!graph.data && graph.loading && <Loading as="rows" rows={2}>Loading facts…</Loading>}
        {!adding && graph.data && !graph.data.claims.length && <p>No facts from this document</p>}
        {graph.data?.claims.map((claim) => {
          return (
            <div className="document-fact" key={claim.id}>
              <strong>
                {label(claim.subject)} {predicateById(claim.predicate)?.label ?? claim.predicate}{' '}
                {label(claim.object)}
              </strong>
              <small>
                {keptEarlier(claim)
                  ? 'Was true earlier'
                  : claim.status === 'accepted' && claim.extractedBy.startsWith('manual:')
                    ? 'Added by a person'
                    : claim.status}{' '}
                · {claim.validTime ? dateLabel(claim.validTime) : 'Document date unknown'}
              </small>
              <details className="source-details">
                <summary>Source details</summary>
                {claim.quote && !predicateById(claim.predicate)?.sensitive && <q>{claim.quote}</q>}
                <small>
                  Version {claim.versionId} · Recorded {timestamp(claim.ingestTime)}
                </small>
              </details>
              <Identifier space={space} claim={claim} writable={!!editable && !!claim.editToken} />
              {editable && <SourceActions space={space} claim={claim} />}
            </div>
          );
        })}
      </Corrections>
    </details>
  );
}

export function FileView(props: Props) {
  const { space, file, version } = props;
  return (
    <>
      <FileIntro {...props} />
      {version ? <Preview key={version.id} {...props} version={version} /> : <p>No stored content available</p>}
      <FileReadings {...props} />
      <FileInfo {...props} />
      <FileVersions {...props} />
      <Access inherited space={space} id={file.folder_id} />
      <Comments {...props} />
      <Related {...props} />
      <FileFacts key={file.id} {...props} />
    </>
  );
}
