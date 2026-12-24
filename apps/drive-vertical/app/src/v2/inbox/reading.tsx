import { useState } from 'react';
import { ArrowLeft, Check, ThumbsDown, ThumbsUp, Undo2 } from 'lucide-react';
import { reads, type Space, useRead } from '../data';
import { Loading, ReadError } from '../ui';
import { LessOf, useSave } from './relevance';
import { Messages, Whereabouts, type Thread } from './thread';

export const Back = ({ onClose }: { onClose: () => void }) => (
  <button type="button" className="inbox-back" onClick={onClose}>
    <ArrowLeft size={19} aria-hidden />
    Inbox
  </button>
);

/** One conversation beside the list. */
export function Reading({ space, threadId, onClose, onDone }: { space: Space; threadId: string; onClose: () => void; /** It was put away: something else is to be shown. */ onDone: () => void }) {
  const read = useRead(space, reads.getMessageThread({ threadId }));
  const t = read.data;
  return (
    <section className="inbox-thread" aria-label="Conversation">
      <div className="inbox-bar relevance">
        <Back onClose={onClose} />
        {t && <Actions space={space} thread={t} onDone={onDone} />}
      </div>
      <ReadError space={space} name="Conversation" error={read.error} />
      {read.loading && !t && <Loading as="rows" rows={3}>Loading conversation…</Loading>}
      {t && (
        <>
          <h2 className="inbox-title">{t.title ?? t.channel.name ?? 'Conversation'}</h2>
          <Whereabouts thread={t} />
          <Messages thread={t} />
        </>
      )}
    </section>
  );
}

function Actions({ space, thread: t, onDone }: { space: Space; thread: Thread; onDone: () => void }) {
  const { error, busy, save } = useSave(space);
  const [asking, ask] = useState(false);
  const vote = (vote: 'up' | 'down' | null, about?: 'channel' | 'sender' | 'thread') =>
    save(t.id, (api) => api.voteMessageThread({ threadId: t.id, vote, ...(about ? { about } : {}) }));
  const from = t.messages_in_order.findLast((m) => !m.from_receiver && !m.deleted_at)?.sender_name;
  return (
    <>
      <wa-button
        size="small"
        appearance="plain"
        disabled={busy}
        title={t.away ? undefined : 'Out of the list until something new is written'}
        onClick={async () => {
          const away = !t.away;
          if ((await save(t.id, (api) => api.putAwayMessageThread({ threadId: t.id, away }))) && away) onDone();
        }}
      >
        {t.away ? <Undo2 slot="start" size={17} aria-hidden /> : <Check slot="start" size={17} aria-hidden />}
        {t.away ? 'Bring back' : 'Done'}
      </wa-button>
      <span className="grow" />
      <span className="thumbs">
        <button type="button" className="icon" title={'More from ' + (t.channel.name ?? 'here')} aria-label="More like this" aria-pressed={t.vote === 'up'} disabled={busy} onClick={() => vote(t.vote === 'up' ? null : 'up')}>
          <ThumbsUp size={18} aria-hidden />
        </button>
        <button
          type="button"
          className="icon"
          title="Less like this"
          aria-label="Less like this"
          aria-pressed={t.vote === 'down'}
          disabled={busy}
          onClick={async () => {
            if (t.vote === 'down') return void vote(null);
            // Just this one until they say more, as on My Day.
            if (await vote('down', 'thread')) ask(true);
          }}
        >
          <ThumbsDown size={18} aria-hidden />
        </button>
      </span>
      {error && <p role="alert">{error}</p>}
      {asking && t.vote === 'down' && (
        <LessOf name={t.title ?? ''} channel={t.channel.name} sender={from} onLess={async (about) => (await vote('down', about)) && ask(false)} onJust={() => ask(false)} onUndo={async () => (await vote(null)) && ask(false)} />
      )}
    </>
  );
}
