import { useRef } from 'react';
import { ArrowUp } from 'lucide-react';
import { versionContentUrl } from '../../api';
import { reads, useRead, type Space } from '../data';
import { initials } from '../contacts/model';
import { Loading, ReadError } from '../ui';
import type { Props } from './about';
import { timestamp } from './display';
import { useFileDraft } from './drafts';
import { usePaged } from './pages';
import { useWrite } from './write';

type Version = NonNullable<ReturnType<typeof useVersions>['rows']>[number];
type Comment = NonNullable<ReturnType<typeof useComments>['rows']>[number];
type Entry = { at: string; version: Version } | { at: string; comment: Comment };
const useVersions = (space: Space, fileId: string) => usePaged(space, reads.fileVersions({ fileId, limit: 20, order: 'desc' }));
const useComments = (space: Space, fileId: string) => usePaged(space, reads.listComments({ fileId, limit: 30, order: 'desc' }));

/** Who the ids of a version are, for whoever may list the space's people. */
function useNames(space: Space) {
  const people = useRead(space, reads.listPeople({ limit: 200 })).data?.people;
  return (id: string) => {
    const person = people?.find((p) => p.principal === id);
    const known = person?.name ?? person?.email ?? '';
    if (space.viewer && id === space.viewer) return { who: 'You', full: known };
    if (person) return { who: known || 'Someone here', full: known };
    // Someone who has left, or what fetched it from a source. An id says nothing to a reader.
    return /[\s@]/.test(id) ? { who: id, full: id } : { who: 'Unknown', full: '' };
  };
}

/**
 * Every version and comment, newest first. Each comes a page at a time, so what is older than the last
 * one read of either waits: something could still belong before it.
 */
export function History({ space, file, version, canWrite, onShow, shown }: Props & { /** Opens an earlier version. */ onShow?: (id: string) => void; shown?: string }) {
  const versions = useVersions(space, file.id);
  const comments = useComments(space, file.id);
  const name = useNames(space);
  const all: Entry[] = [
    ...(versions.rows ?? []).map((v) => ({ at: v.created_at, version: v })),
    ...(comments.rows ?? []).map((c) => ({ at: c.created_at, comment: c })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const unread = [versions.hasMore && versions.rows?.at(-1)?.created_at, comments.hasMore && comments.rows?.at(-1)?.created_at].filter((at): at is string => !!at);
  const since = unread.sort().at(-1);
  const entries = since ? all.filter((e) => e.at >= since) : all;
  const paging = versions.paging || comments.paging;
  const loading = (versions.loading && !versions.paging) || (comments.loading && !comments.paging);
  const oldest = !versions.hasMore && versions.rows?.at(-1)?.id;
  const more = () => {
    if (versions.hasMore && versions.rows?.at(-1)?.created_at === since) versions.more();
    if (comments.hasMore && comments.rows?.at(-1)?.created_at === since) comments.more();
  };
  return (
    <div className="history">
      <Write space={space} file={file} />
      <ReadError space={space} name="versions" error={versions.error} />
      <ReadError space={space} name="comments" error={comments.error} />
      <ol>
        {entries.map((entry) =>
          'version' in entry ? (
            <VersionEntry
              key={entry.version.id}
              space={space}
              file={file}
              v={entry.version}
              {...name(entry.version.created_by)}
              current={entry.version.id === version?.id}
              first={entry.version.id === oldest}
              canWrite={canWrite}
              shown={(shown ?? version?.id) === entry.version.id}
              onShow={onShow}
            />
          ) : (
            <CommentEntry key={entry.comment.id} space={space} fileId={file.id} comment={entry.comment} />
          ),
        )}
      </ol>
      {loading && <Loading as="rows" rows={3}>Loading history…</Loading>}
      {(paging || since) && !versions.error && !comments.error && (
        // Web Awesome blocks activation while loading. Native disabled would drop focus.
        <wa-button size="small" loading={paging} aria-disabled={paging ? 'true' : undefined} onClick={more}>
          Show earlier
        </wa-button>
      )}
    </div>
  );
}

function Who({ name }: { name: string }) {
  return (
    <span className="who" aria-hidden>
      {name ? initials(name) : '·'}
    </span>
  );
}
function VersionEntry({ space, file, v, who, full, current, first, canWrite, shown, onShow }: { space: Space; file: Props['file']; v: Version; who: string; full: string; current: boolean; first: boolean; canWrite: boolean; shown: boolean; onShow?: (id: string) => void }) {
  const source = useRead(space, reads.getSource());
  const { run, busy, status } = useWrite(space);
  const stored = v.source === 'blob' && v.blob_ref;
  return (
    <li>
      <Who name={full} />
      <div className="entry">
        <p className="entry-head">
          <strong>{who}</strong> <time dateTime={v.created_at}>{timestamp(v.created_at)}</time>
        </p>
        <p>
          {first ? 'Added the document' : 'Saved a new version'}
          {current && <span className="mark-current">Current</span>}
          {v.keep && <span className="mark-current">Kept</span>}
        </p>
        <div className="entry-actions">
          {onShow && !current && !shown && (
            <button type="button" className="text-button" onClick={() => onShow(v.id)}>
              Open
            </button>
          )}
          {stored && (
            <a href={versionContentUrl(file.id, v.id, space.site.slug)} download={file.name}>
              Download
            </a>
          )}
          {stored && canWrite && source.data?.source === null && !current && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() =>
                window.confirm('Restore this version of ' + file.name + ' in ' + space.site.name + '?') &&
                run(['restore', v.id], (c) => c.restoreVersion({ fileId: file.id, versionId: v.id }))
              }
            >
              Restore
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => run(['keep', v.id, !v.keep], (c) => c.keepVersion({ fileId: file.id, versionId: v.id, keep: !v.keep }))}
            >
              {v.keep ? 'Stop keeping' : 'Keep'}
            </button>
          )}
        </div>
        {status}
      </div>
    </li>
  );
}
function CommentEntry({ space, fileId, comment }: { space: Space; fileId: string; comment: Comment }) {
  const { run, busy, status } = useWrite(space);
  return (
    <li>
      <Who name={comment.authorLabel} />
      <div className="entry">
        <p className="entry-head">
          <strong>{comment.authorLabel}</strong> <time dateTime={comment.created_at}>{timestamp(comment.created_at)}</time>
        </p>
        <p className="entry-comment">{comment.body}</p>
        {comment.canDelete && (
          <div className="entry-actions">
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => window.confirm('Delete this comment?') && run(comment.id, (c) => c.deleteComment({ fileId, commentId: comment.id }))}
            >
              Delete<span className="sr-only"> comment</span>
            </button>
          </div>
        )}
        {status}
      </div>
    </li>
  );
}

/** At the top, where what is written appears. */
function Write({ space, file }: { space: Space; file: Props['file'] }) {
  const [draft, set] = useFileDraft(space, file.id, 'comment');
  const body = draft?.body ?? '';
  const posting = useRef(false);
  const pending = !!draft?.pending;
  async function post() {
    if (!draft || !body.trim() || pending || posting.current) return;
    posting.current = true;
    set({ ...draft, pending: true, error: undefined });
    try {
      await space.client(draft.key).addComment({ fileId: file.id, body: body.trim() });
      space.saved();
      set(undefined);
    } catch (error) {
      set({ ...draft, pending: false, error: (error instanceof Error && error.message) || 'Comment failed. Try again.' });
    } finally {
      posting.current = false;
      space.refresh();
    }
  }
  return (
    <form
      className="write-comment"
      onSubmit={(e) => {
        e.preventDefault();
        void post();
      }}
    >
      <div className="write-box">
        <textarea
          aria-label="New comment"
          placeholder="Write a comment"
          rows={1}
          disabled={pending}
          value={body}
          onChange={(e) => set(e.target.value ? { body: e.target.value, key: crypto.randomUUID() } : undefined)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
            e.preventDefault();
            void post();
          }}
        />
        <button type="submit" aria-label="Post comment" title="Post comment" disabled={pending || !body.trim()}>
          <ArrowUp size={18} aria-hidden />
        </button>
      </div>
      {draft?.error && (
        <p role="alert">
          {space.site.name} · {draft.error}
        </p>
      )}
      {pending && <p role="status">Posting comment…</p>}
    </form>
  );
}
