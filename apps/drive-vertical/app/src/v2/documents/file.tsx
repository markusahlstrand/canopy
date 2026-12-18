import { FactForm } from '../memory/fact-form';
import { useLeaveWarning } from '../unsaved';
import { dateLabel, label } from '../memory/evidence';
import { keptEarlier, predicateById } from '@canopy/scope-drive/spec/model';
import { DocumentReadings } from '../../document-readings';
import { Access } from './access';
import { SourceNote } from './source';
import { Actions } from './actions';
import { timestamp } from './display';
import { useRef, useState } from 'react';
import { getSpaceSettings, versionContentUrl } from '../../api';
import { fileLink } from '../../file-links';
import { reads, useRead, type Space } from '../data';
import type { DriveClient } from '../api.generated';
import { useFileDraft } from './drafts';
import { ReadError } from '../ui';
import { Pages } from './pages';
import { Preview } from './preview';
import { useWrite } from './write';

type Props = { space: Space } & Awaited<ReturnType<DriveClient['getFile']>>;
type Details = Awaited<ReturnType<DriveClient['fileDetails']>>;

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
function Comments({ space, file }: Props) {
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
    <details className="panel">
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
function Related({ space, file, canWrite }: Props) {
  const fileId = file.id;
  const links = useRead(space, reads.fileTasks({ fileId }));
  const { run, status, busy } = useWrite(space);
  const [choose, set] = useState(false);
  const writable = canWrite && links.data?.canWrite;
  return (
    <>
      <details className="panel">
        <summary>Linked tasks</summary>
        <ReadError space={space} name="Linked tasks" error={links.error} />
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
function AddFact({
  space,
  fileId,
  versionId,
  close,
  stale,
}: {
  space: Space;
  fileId: string;
  versionId: string;
  close: () => void;
  stale: boolean;
}) {
  const directory = useRead(space, reads.graphEntities({ limit: 500 }));
  const { run, busy, status } = useWrite(space);
  useLeaveWarning(true);
  return (
    <div className="editor">
      <small>Source · {space.site.name} · This document</small>
      <ReadError name="Entities" space={space} error={directory.error} />
      {directory.data?.entities.length === 500 && <small>Showing the first 500 entities.</small>}
      {stale && <p role="alert">This document or its access changed. Cancel and reopen to use the latest version.</p>}
      <FactForm
        entities={directory.error ? [] : (directory.data?.entities.map((row) => row.entity) ?? [])}
        busy={busy}
        stale={stale}
        cancel={close}
        save={(fact) => {
          const input = { fileId, claimIds: [], decision: 'add' as const, addition: { versionId, fact } };
          void run(input, (client) => client.decideGraphClaims(input), close);
        }}
      />
      {status}
    </div>
  );
}

export function FileView(props: Props) {
  const { space, file, version, canWrite } = props;
  const fileId = file.id;
  const graph = useRead(space, reads.fileGraph({ fileId }));
  const [adding, add] = useState<{ fileId: string; versionId: string }>();
  const editable = canWrite && graph.data?.canWrite && !graph.error && version;
  const details = useRead(space, reads.fileDetails({ fileId }));
  const source = useRead(space, reads.getSource());
  const { run, busy, status } = useWrite(space);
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
      {canWrite && !source.error && source.data?.source === null && <Actions item={file} space={space} />}
      {version ? <Preview key={version.id} {...props} version={version} /> : <p>No stored content available</p>}
      {!graph.error && version && (
        <DocumentReadings
          className="panel editor"
          readings={graph.data?.readings?.filter((r) => r.versionId === version.id) ?? []}
        />
      )}
      <ReadError space={space} name="Details" error={details.error} />
      <details className="panel">
        <summary>Details</summary>
        {details.data && <Metadata {...props} details={details.data} />}
      </details>
      <details className="panel">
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
              {canWrite && (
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
      <Access inherited space={space} id={file.folder_id} />
      <Comments {...props} />
      <Related {...props} />
      <details className="panel">
        <summary>Facts from this document</summary>
        <ReadError space={space} name="Graph" error={graph.error} />
        {adding && adding.fileId === fileId ? (
          <AddFact
            space={space}
            {...adding}
            stale={!editable || adding.versionId !== editable.id}
            close={() => add(undefined)}
          />
        ) : (
          editable && <wa-button onClick={() => add({ fileId, versionId: editable.id })}>Add a fact</wa-button>
        )}
        {!adding && graph.data && !graph.data.claims.length && <p>No facts from this document</p>}
        {graph.data?.claims.map((claim) => {
          return (
            <div className="editor" key={claim.id}>
              <strong>
                {label(claim.subject)} {predicateById(claim.predicate)?.label ?? claim.predicate} {label(claim.object)}
              </strong>
              <details>
                <summary>Source details</summary>
                {claim.quote && <q>{claim.quote}</q>}
                <small>
                  Version {claim.versionId} · Recorded {timestamp(claim.ingestTime)}
                </small>
              </details>
              <small>
                {keptEarlier(claim)
                  ? 'Was true earlier'
                  : claim.status === 'accepted' && claim.extractedBy.startsWith('manual:')
                    ? 'Added by a person'
                    : claim.status}{' '}
                · {claim.validTime ? dateLabel(claim.validTime) : 'Document date unknown'}
              </small>
            </div>
          );
        })}
      </details>
    </>
  );
}
