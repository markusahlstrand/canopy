import { useEffect } from 'react';
import { Lock, Users } from 'lucide-react';
import { sourceLabel } from '../../source-notes';
import { reads, useActive, useReads, useSources, type SectionProps, type Space } from '../data';
import { useMessageInbox } from '../inbox/inbox-state';
import { useHash } from '../route';
import { Empty, Loading, Pending, ReadError } from '../ui';
import { CONNECTIONS } from './personal';
import { SpaceSource } from './source';
import './style.css';

/**
 * Connections: everything Canopy reads from somewhere else. First the person's own accounts, which
 * only they see, then where each space's files come from, which everyone in that space sees and someone
 * who manages it can change. a3doc and Qonto are set up here; the other sources still in v1.
 */
export default function Connections({ visible, current }: SectionProps) {
  const sources = useSources(visible);
  const people = useReads(visible, reads.peopleAccess());
  useLanding(!sources.some((s) => s.loading));
  const stopped = sources.filter((s) => s.data?.source && s.data.signIn);
  return (
    <div className="connections-page">
      {stopped.length > 0 && (
        <wa-callout variant="warning">
          {stopped.map(({ space, data }) => (
            <p key={space.site.slug}>
              <strong>{space.site.name}</strong> needs a new sign-in to {sourceLabel(data?.source?.provider)}.{' '}
              <a href={'#source-' + space.site.slug}>
                See what happened<span className="wa-visually-hidden"> in {space.site.name}</span>
              </a>
            </p>
          ))}
        </wa-callout>
      )}
      <Personal current={current} />
      <section aria-labelledby="connections-spaces">
        <h2 id="connections-spaces">
          <Users size={19} aria-hidden /> Your spaces
        </h2>
        <p className="muted">
          Shared with everyone in the space. A space can keep its files in Canopy, or take them from a3doc, Qonto or S3 storage such as a
          NAS, so that they show up here by themselves. Only someone who manages a space can change this.
        </p>
        <Pending of={sources} empty={sources.every((s) => !s.data)} as="rows" rows={Math.min(visible.length, 4)}>
          Loading your spaces…
        </Pending>
        <div className="panel">
          {sources
            .filter((s) => s.data || s.error)
            .sort((a, b) => rank(a) - rank(b))
            .map(({ space, data, error }) => (
              <SpaceSource key={space.site.slug} space={space} read={data} error={error} access={people.find((p) => p.space === space)} />
            ))}
          {!visible.length && <Empty>No spaces in this view.</Empty>}
        </div>
      </section>
    </div>
  );
}

type Read = ReturnType<typeof useSources>[number];
/** What needs someone first, then what is connected, then the rest; each in the sidebar's order. */
const rank = ({ data, error }: Read) => (data?.signIn ? 0 : error ? 1 : data?.source ? 2 : 3);

function Personal({ current }: { current?: Space }) {
  const active = useActive();
  // The panels below look it up; this only listens, so it is not asked for once more.
  const { inbox } = useMessageInbox(false);
  // Canopy makes the inbox these land in only for someone who manages the space v1 has open. Once there is one, anyone may connect to their own.
  const [access] = useReads(current ? [current] : [], reads.peopleAccess());
  const unmade = inbox === null;
  const refused = unmade && access?.data?.canManage === false;
  return (
    <section aria-labelledby="connections-personal">
      <h2 id="connections-personal">
        <Lock size={19} aria-hidden /> Your accounts
      </h2>
      <p className="muted">
        Only you can see these. Connect GitHub or Slack, and the conversations that concern you show up in your Inbox and in search, beside
        your tasks and documents.
      </p>
      {refused && (
        <wa-callout>
          You can’t connect GitHub or Slack yet. For now, it takes someone who manages the space that is open in Canopy v1. That is{' '}
          {current?.site.name}, which you don’t manage. Open a space you manage there, or ask to become a manager of {current?.site.name}.
        </wa-callout>
      )}
      {CONNECTIONS.map(({ id, name, about, Panel }) => (
        <section key={id} id={'connection-' + id} aria-labelledby={'connection-name-' + id} tabIndex={-1} className="panel connection">
          <div className="row">
            <div className="grow">
              <h3 id={'connection-name-' + id}>{name}</h3>
              <small>{about}</small>
            </div>
          </div>
          {refused ? null : unmade && access?.loading ? <Loading as="rows" rows={1}>Checking your connections…</Loading> : <Panel active={active} />}
        </section>
      ))}
    </section>
  );
}

/** Arrived at one connection or space (`#connection-slack`, `#source-family`): show it, and put the keyboard there. */
function useLanding(ready: boolean) {
  const active = useActive();
  const hash = useHash();
  // The accounts are there from the start; the spaces only once they have answered.
  const there = hash.startsWith('#connection-') || (ready && hash.startsWith('#source-'));
  useEffect(() => {
    if (!active || !there) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(decodeURIComponent(hash.slice(1)));
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, there, hash]);
}
