import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Lock, Minus, Plus, ThumbsDown, ThumbsUp } from 'lucide-react';
import type { DriveClient } from '../api.generated';
import { reads, useActive, useRead, useReads, type Space } from '../data';
import { Empty, Loading, ReadError, SectionLink, SidePanel } from '../ui';
import { reason } from './approvals';
import { askForNewSometimes, useInboxSpace, useMessageInbox, when, type Provider } from './inbox-state';
import { Picture } from './picture';
import { ThreadPanel } from './thread';
import './style.css';

type Relevant = Awaited<ReturnType<DriveClient['relevantThreads']>>;
export type RelevantThread = Relevant['worth'][number];
type Weight = Awaited<ReturnType<DriveClient['relevanceWeights']>>['weights'][number];
type About = 'channel' | 'sender' | 'thread';

/** Why a conversation is where it is, in the words shown under it. */
export function whyText({ why, about }: Pick<RelevantThread, 'why' | 'about'>): string {
  const who = about ?? 'Someone';
  switch (why) {
    case 'direct': return `${who} wrote to you`;
    case 'mention': return `${who} mentions you`;
    case 'answered': return `${who} answered you`;
    case 'more-channel':
    case 'more-sender': return `You asked for more from ${who}`;
    case 'recent': return `New in ${about ?? 'a conversation'}`;
    case 'less-channel':
    case 'less-sender': return `You asked for less from ${who}`;
    case 'automatic': return `Written by an app, ${who}`;
    case 'outranked': return `Less recent than what is shown, in ${about ?? 'a conversation'}`;
  }
}
export const titleOf = (t: Pick<RelevantThread, 'title' | 'latest'>) => t.title ?? t.latest?.excerpt ?? '(removed)';

/**
 * A thumbed-down row stays where it was, asking what to see less of, though the read has already left
 * it out. `at` is where it was; the ones after it in the list keep their order.
 */
export function withAsked(rows: RelevantThread[], asked: { at: number; thread: RelevantThread }[]) {
  const list: { thread: RelevantThread; asking: boolean }[] = rows
    .filter((r) => !asked.some((a) => a.thread.id === r.id))
    .map((thread) => ({ thread, asking: false }));
  for (const { at, thread } of [...asked].sort((a, b) => a.at - b.at)) list.splice(at, 0, { thread, asking: true });
  return list;
}

export type Relevance = { space: Space | null; data?: Relevant; error?: string; loading: boolean };

/** What the person's own conversations have for them now. Nothing at all for someone with no inbox. */
export function useRelevance(): Relevance {
  const active = useActive();
  const { inbox } = useMessageInbox(active);
  const space = useInboxSpace(inbox?.ready ? inbox.slug : null);
  const read = useReads(space ? [space] : [], reads.relevantThreads({}))[0];
  // There are no webhooks yet, so opening the page is what asks for what is new, unless the
  // Inbox just did. A failure is told in the Inbox, where each account stands.
  useEffect(() => {
    if (!space || !active) return;
    let stopped = false;
    askForNewSometimes()?.then(() => !stopped && space.refresh(), () => {});
    return () => {
      stopped = true;
    };
  }, [space, active]);
  return { space, data: read?.data, error: read?.error, loading: !!read?.loading };
}

/** One change at a time per list, saved at once; the lists are read again after it. */
export function useSave(space: Space) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(0);
  const busy = useRef(new Set<string>());
  async function save(id: string, change: (api: DriveClient) => Promise<unknown>): Promise<boolean> {
    if (busy.current.has(id)) return false;
    busy.current.add(id);
    setSaving((n) => n + 1);
    setError('');
    try {
      await change(space.client(crypto.randomUUID()));
      space.saved();
      return true;
    } catch (e) {
      setError(reason(e));
      return false;
    } finally {
      busy.current.delete(id);
      setSaving((n) => n - 1);
      space.refresh();
    }
  }
  return { error, save, busy: saving > 0 };
}

/** What a thumbs down is about. Nothing has to be answered: until then it is just this one. */
export function LessOf({ name, channel, sender, onLess, onJust, onUndo }: { name: string; channel?: string | null; sender?: string | null; onLess: (about: 'channel' | 'sender') => void; onJust: () => void; onUndo: () => void }) {
  return (
    <div className="row less" role="group" aria-label={'Less of what? ' + name}>
      <span>Less of what?</span>
      {channel && (
        <button type="button" onClick={() => onLess('channel')}>
          {channel}
        </button>
      )}
      {sender && (
        <button type="button" onClick={() => onLess('sender')}>
          {sender}
        </button>
      )}
      <button type="button" onClick={onJust}>
        Just this one
      </button>
      <button type="button" className="undo" onClick={onUndo}>
        Undo
      </button>
    </div>
  );
}

function Title({ thread, onOpen }: { thread: RelevantThread; onOpen: () => void }) {
  return (
    <button type="button" className="open grow" onClick={onOpen}>
      <strong>
        {thread.channel.visibility !== 'public' && <Lock size={13} aria-label="Private" />}
        {titleOf(thread)}
      </strong>
      <small>
        {whyText(thread)} · {when(thread.last_message_at)}
      </small>
    </button>
  );
}

/** What somebody waits for. No thumbs here: these are never ranked, only answered or put away. */
export function Waiting({ of: { space, data, error } }: { of: Relevance }) {
  if (!space || (!data?.needs.length && !error)) return null;
  return <WaitingList space={space} needs={data?.needs ?? []} error={error} />;
}
function WaitingList({ space, needs, error }: { space: Space; needs: RelevantThread[]; error?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const { error: failed, save } = useSave(space);
  return (
    <section className="relevance" aria-labelledby="waiting-title">
      <h2 id="waiting-title">To answer</h2>
      <ReadError space={space} name="Conversations" error={error} />
      {failed && <p role="alert">{failed}</p>}
      <div className="panel">
        {needs.map((t) => (
          <div className="row" key={t.id}>
            <Title thread={t} onOpen={() => setOpen(t.id)} />
            <button
              type="button"
              className="icon"
              title="Done, until something new is written"
              aria-label={'Done: ' + titleOf(t)}
              onClick={() => save(t.id, (api) => api.putAwayMessageThread({ threadId: t.id, away: true }))}
            >
              <Check size={18} aria-hidden />
            </button>
          </div>
        ))}
      </div>
      {open && <ThreadPanel space={space} threadId={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

export function WorthKnowing({ of: { space, data, loading } }: { of: Relevance }) {
  if (!space) return null;
  return (
    <section className="relevance" aria-labelledby="worth-title">
      {data ? <WorthList space={space} data={data} /> : loading && <Loading as="rows" rows={3}>Loading conversations…</Loading>}
    </section>
  );
}
function WorthList({ space, data }: { space: Space; data: Relevant }) {
  const [open, setOpen] = useState<string | null>(null);
  const [heldOpen, setHeldOpen] = useState(false);
  const [asked, setAsked] = useState<{ at: number; thread: RelevantThread }[]>([]);
  const { error, save } = useSave(space);
  const list = withAsked(data.worth, asked);
  const vote = (threadId: string, vote: 'up' | 'down' | null, about?: About) =>
    save(threadId, (api) => api.voteMessageThread({ threadId, vote, ...(about ? { about } : {}) }));
  const settle = (id: string) => setAsked((all) => all.filter((a) => a.thread.id !== id));

  async function less(thread: RelevantThread, at: number) {
    // Just this one until they say more: pressing it is enough, answering is not required.
    setAsked((all) => [...all, { at, thread }]);
    if (!(await vote(thread.id, 'down', 'thread'))) settle(thread.id);
  }
  return (
    <>
      <div className="heading">
        <h2 id="worth-title">
          <SectionLink href="/feeds">
            Worth knowing
            <ChevronRight size={17} aria-hidden />
          </SectionLink>
        </h2>
        {data.held.total > 0 && (
          <button type="button" className="held" onClick={() => setHeldOpen(true)}>
            {data.held.total} held back
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {list.length ? (
        <div className="panel">
          {list.map(({ thread: t, asking }, at) =>
            asking ? (
              <LessOf
                key={t.id}
                name={titleOf(t)}
                channel={t.channel.name}
                sender={t.latest?.sender_name}
                onLess={async (about) => (await vote(t.id, 'down', about)) && settle(t.id)}
                onJust={() => settle(t.id)}
                onUndo={async () => (await vote(t.id, null)) && settle(t.id)}
              />
            ) : (
              <div className="row" key={t.id}>
                <Title thread={t} onOpen={() => setOpen(t.id)} />
                <Picture of={t.image} />
                <span className="thumbs">
                  <button
                    type="button"
                    className="icon"
                    title={'More from ' + (t.channel.name ?? 'here')}
                    aria-label={'More like this: ' + titleOf(t)}
                    aria-pressed={t.vote === 'up' ? 'true' : 'false'}
                    onClick={() => vote(t.id, t.vote === 'up' ? null : 'up')}
                  >
                    <ThumbsUp size={18} aria-hidden />
                  </button>
                  <button type="button" className="icon" title="Less like this" aria-label={'Less like this: ' + titleOf(t)} onClick={() => less(t, at)}>
                    <ThumbsDown size={18} aria-hidden />
                  </button>
                </span>
              </div>
            ),
          )}
        </div>
      ) : (
        <Empty>Nothing new in your conversations this week.</Empty>
      )}
      {open && <ThreadPanel space={space} threadId={open} onClose={() => setOpen(null)} />}
      {heldOpen && <HeldBack space={space} total={data.held.total} onClose={() => setHeldOpen(false)} />}
    </>
  );
}

const WORDS: Record<number, string> = { [-3]: 'Never', [-2]: 'Seldom', [-1]: 'Less', 0: 'As it comes', 1: 'More', 2: 'Often', 3: 'Always first' };

/** How much the person sees of each channel and writer, of one kind of source or of all. */
export function Weights({ space, provider, onChange }: { space: Space; provider?: Provider; onChange?: () => void }) {
  const weights = useRead(space, reads.relevanceWeights({}));
  const { error, save } = useSave(space);
  const list = (weights.data?.weights ?? []).filter((w) => !provider || w.provider === provider);
  const set = async (w: Weight, by: number) =>
    (await save(w.kind + w.key, (api) => api.setRelevanceWeight({ kind: w.kind, key: w.key, weight: w.weight + by }))) && onChange?.();
  return (
    <>
      <ReadError space={space} name="What you see more of" error={weights.error} />
      {error && <p role="alert">{error}</p>}
      {weights.loading && !weights.data && <Loading as="rows" rows={3}>Loading what you see more of…</Loading>}
      <ul className="weights">
        {list.map((w) => (
          <li key={w.kind + w.key}>
            <span className="grow">
              {w.name ?? '(removed)'}
              <small>{WORDS[w.weight]}</small>
            </span>
            <button type="button" className="icon" aria-label={'Less from ' + w.name} disabled={w.weight <= -3} onClick={() => set(w, -1)}>
              <Minus size={16} aria-hidden />
            </button>
            <span className="scale" aria-hidden="true">
              {[-2, -1, 0, 1, 2, 3].map((n) => (
                <i key={n} className={n <= w.weight ? 'on' : undefined} />
              ))}
            </span>
            <button type="button" className="icon" aria-label={'More from ' + w.name} disabled={w.weight >= 3} onClick={() => set(w, 1)}>
              <Plus size={16} aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** What was held back and why, and what the person sees more or less of. */
function HeldBack({ space, total, onClose }: { space: Space; total: number; onClose: () => void }) {
  const read = useRead(space, reads.relevantThreads({ held: 100 }));
  const { error, save } = useSave(space);
  const held = read.data?.held;
  return (
    <SidePanel title={(held?.total ?? total) + ' held back'} onClose={onClose}>
      <div className="relevance">
        <ReadError space={space} name="Conversations" error={read.error} />
        {error && <p role="alert">{error}</p>}
        <h3>What you see more of</h3>
        <p className="muted">What is waiting for an answer from you is always shown, whatever you choose here.</p>
        <Weights space={space} />
        <h3>Held back this week</h3>
        {read.loading && !held && <Loading as="rows" rows={4}>Loading what was held back…</Loading>}
        {held?.entries.map((t) => (
          <div className="row" key={t.id}>
            <span className="grow">
              <strong>{titleOf(t)}</strong>
              <small>{whyText(t)}</small>
            </span>
            <button
              type="button"
              className="icon"
              title={'More from ' + (t.channel.name ?? 'here')}
              aria-label={'More like this: ' + titleOf(t)}
              onClick={() => save(t.id, (api) => api.voteMessageThread({ threadId: t.id, vote: 'up' }))}
            >
              <ThumbsUp size={18} aria-hidden />
            </button>
          </div>
        ))}
        {held && held.total > held.entries.length && <p className="muted">The newest {held.entries.length} of {held.total}.</p>}
      </div>
    </SidePanel>
  );
}
