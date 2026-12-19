import { useEffect } from 'react';
import { Lock } from 'lucide-react';
import { reads, useActive, useReads, type Space } from '../data';
import { useMessageInbox } from '../inbox/inbox-state';
import { useHash } from '../route';
import { Loading } from '../ui';
import { CONNECTIONS } from './personal';
import './style.css';

/** The person's own accounts, which only they see. Where a space's files come from is on the space's page. */
export default function Connections({ current }: { current?: Space }) {
  useLanding();
  return (
    <div className="connections-page">
      <Personal current={current} />
    </div>
  );
}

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

/** Arrived at one account (`#connection-slack`): show it, and put the keyboard there. */
function useLanding() {
  const active = useActive();
  const hash = useHash();
  useEffect(() => {
    if (!active || !hash.startsWith('#connection-')) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(decodeURIComponent(hash.slice(1)));
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, hash]);
}
