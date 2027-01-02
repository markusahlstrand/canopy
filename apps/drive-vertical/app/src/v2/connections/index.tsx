import { useContext, useEffect } from 'react';
import { Lock } from 'lucide-react';
import { AllSpaces, reads, useActive, useReads } from '../data';
import { NO_INBOX, useMessageInbox } from '../inbox/inbox-state';
import { useHash } from '../route';
import { Loading } from '../ui';
import { Assistants } from './assistants';
import { CONNECTIONS } from './personal';
import './style.css';

/** The person's own accounts, which only they see, and what assistants may do with what those bring in. Where a space's files come from is on the space's page. */
export default function Connections() {
  useLanding();
  return (
    <div className="connections-page">
      <Personal />
      <Assistants />
    </div>
  );
}

function Personal() {
  const active = useActive();
  // The panels below look it up; this only listens, so it is not asked for once more.
  const { inbox } = useMessageInbox(false);
  // The inbox these land in is made for someone who manages a space, whichever. Once there is one, anyone may connect to their own.
  const spaces = useContext(AllSpaces);
  const unmade = inbox === null;
  const access = useReads(unmade ? spaces : [], reads.peopleAccess());
  const checking = access.some((a) => a.loading) && !access.some((a) => a.data?.canManage);
  const refused = unmade && !!access.length && access.every((a) => a.data?.canManage === false);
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
          {NO_INBOX} Make a space of your own, or ask to manage one you are in.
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
          {refused ? null : unmade && checking ? <Loading as="rows" rows={1}>Checking your connections…</Loading> : <Panel active={active} />}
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
