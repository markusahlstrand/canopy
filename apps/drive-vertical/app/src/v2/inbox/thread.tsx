import { Lock } from 'lucide-react';
import type { DriveClient } from '../api.generated';
import { reads, type Space, useRead } from '../data';
import { Loading, ReadError, SidePanel } from '../ui';
import { when } from './inbox-state';
import { Picture } from './picture';
import './style.css';

export type Thread = Awaited<ReturnType<DriveClient['getMessageThread']>>;
export const KIND: Record<string, string> = { issue: 'Issue', pull_request: 'Pull request', discussion: 'Discussion', thread: 'Thread' };

/** Where a conversation is, and the way to it there. */
export function Whereabouts({ thread: t }: { thread: Thread }) {
  return (
    <p>
      <small>
        {t.channel.visibility !== 'public' && <Lock size={12} aria-label="Private" />}
        {t.channel.name ?? '(removed)'}
        {/* An article is no conversation. */}
        {!(t.kind === 'thread' && t.title) && ' · ' + (KIND[t.kind] ?? t.kind)}
        {t.state && ' · ' + t.state}
        {t.url && (
          <>
            {' · '}
            <a href={t.url} target="_blank" rel="noopener">
              {t.channel.kind === 'repo' ? 'Open in GitHub' : t.title ? 'Open the article' : 'Open in Slack'}
            </a>
          </>
        )}
      </small>
    </p>
  );
}
export function Messages({ thread: t }: { thread: Thread }) {
  return (
    <>
      <Picture of={t.image} />
      {t.messages_in_order.map((m) => (
        <article key={m.id} className={m.from_receiver ? 'mine' : undefined}>
          <header>
            <strong>{m.from_receiver ? 'You' : (m.sender_name ?? (t.channel.kind !== 'repo' && t.title ? t.channel.name : 'Someone'))}</strong>{' '}
            <small>
              {when(m.sent_at)}
              {m.edited_at && ' · edited'}
            </small>
          </header>
          {m.deleted_at ? <p className="muted">This message was deleted.</p> : <p className="body">{m.body}</p>}
        </article>
      ))}
    </>
  );
}

/** A conversation over the page, where the page is not about conversations. */
export function ThreadPanel({ space, threadId, onClose }: { space: Space; threadId: string; onClose: () => void }) {
  const thread = useRead(space, reads.getMessageThread({ threadId }));
  const t = thread.data;
  return (
    <SidePanel title={t?.title ?? 'Conversation'} onClose={onClose}>
      <ReadError space={space} name="Conversation" error={thread.error} />
      {thread.loading && <Loading as="rows" rows={3}>Loading conversation…</Loading>}
      {t && (
        <div className="inbox-thread">
          <Whereabouts thread={t} />
          <Messages thread={t} />
        </div>
      )}
    </SidePanel>
  );
}
