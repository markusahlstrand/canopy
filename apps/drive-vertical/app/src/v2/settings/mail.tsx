import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { ApiError, changeSpaceMail, getSpaceMail, whoami, type SpaceMail } from '../../api';
import { isSender, MOST_SENDERS, parseAllowlist } from '../../mail-senders';
import { reads, useActive, useRead, type Space } from '../data';
import { url } from '../documents/links';
import { Confirm, Loading, Modal, SectionLink } from '../ui';
import { useArrival, useWork } from './use-settings';
import { why } from './why';

const LOOK_AGAIN_MS = 3000;
const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'message' : 'messages'}`;
type Change = Parameters<typeof changeSpaceMail>[0];

/** An address that files what is sent to it in the space: each message a folder in Mail, with its attachments. Only for who manages it. */
export function Mail({ space }: { space: Space }) {
  const { slug, name } = space.site;
  const active = useActive();
  /** Null where there is no mail service to ask. */
  const [mail, set] = useState<SpaceMail | null>();
  const [unread, setUnread] = useState('');
  const [turn, again] = useState(0);
  const { busy, error, said, work, clear } = useWork(slug);
  const [asking, ask] = useState<'senders' | 'rotate' | 'revoke'>();
  const [me, setMe] = useState('');
  const heading = useArrival<HTMLHeadingElement>('#space-mail', mail !== undefined);
  const pending = !!mail?.pending;

  useEffect(() => {
    if (!active) return;
    let left = false;
    const look = () =>
      getSpaceMail(slug).then(
        (now) => {
          if (left) return;
          set(now);
          setUnread('');
        },
        (e) => {
          if (left) return;
          if (e instanceof ApiError && [403, 404, 503].includes(e.status)) set(null);
          else setUnread(why(e));
        },
      );
    void look();
    // A change can still be with the platform: its answer comes by itself.
    const timer = pending ? setInterval(look, LOOK_AGAIN_MS) : undefined;
    return () => {
      left = true;
      clearInterval(timer);
    };
  }, [active, slug, pending, turn]);

  if (mail === null) return null;
  const address = mail?.address;
  const change = (body: Change, done: string) =>
    work(
      async () => {
        const next = await changeSpaceMail(body, slug);
        set(next);
        return next.pending ? '' : done;
      },
      () => ask(undefined),
    );
  const close = () => {
    if (busy) return;
    clear();
    ask(undefined);
  };
  // Forwarding one's own mail is what this is for, so a new list starts with one's own address. It has to be known:
  // an empty list would let anyone in.
  const start = () =>
    work(async () => {
      const { user } = await whoami(slug);
      setMe(user?.email ?? '');
      return '';
    }, () => ask('senders'));

  return (
    <section aria-labelledby="space-mail" className="panel space-mail">
      <h3 id="space-mail" ref={heading} tabIndex={-1}>
        Email to this space
      </h3>
      {!mail ? (
        !unread && <Loading as="rows" rows={1}>Loading the address…</Loading>
      ) : !address && mail.connected ? (
        <p className="muted">The files here are kept somewhere else, so mail can’t be filed in this space.</p>
      ) : (
        <p className="muted">Forward an invoice or a letter, and it is filed here with its attachments, in a folder of its own in Mail.</p>
      )}
      {address && (
        <>
          <div className="mail-address">
            <code>{address.address}</code>
            <wa-button
              size="small"
              appearance="outlined"
              disabled={busy}
              onClick={() =>
                work(async () => {
                  await navigator.clipboard.writeText(address.address).catch(() => {
                    throw new Error('Could not copy it. Select the address and copy it by hand.');
                  });
                  return 'Copied.';
                })
              }
            >
              <Copy size={15} aria-hidden /> Copy<span className="wa-visually-hidden"> the address</span>
            </wa-button>
          </div>
          {mail.connected && <p role="alert">The files here are now kept somewhere else, so mail to this address can’t be filed until that is disconnected.</p>}
          <dl>
            <div>
              <dt>Who may send</dt>
              <dd>{address.allowlist.length ? address.allowlist.join(', ') : 'Anyone who knows the address'}</dd>
            </div>
            <div>
              <dt>Filed so far</dt>
              <dd>
                {mail.messages ? count(mail.messages) : 'Nothing yet'}
                {mail.lastReceivedAt && `, the last on ${new Date(mail.lastReceivedAt).toLocaleString()}`}
                {!!mail.messages && <MailFolder space={space} />}
              </dd>
            </div>
            {address.stats?.pending > 0 && (
              <div>
                <dt>On the way</dt>
                <dd>{count(address.stats.pending)}</dd>
              </div>
            )}
            {address.stats?.rejected > 0 && (
              <div>
                <dt>Turned away</dt>
                <dd>
                  {count(address.stats.rejected)}
                  {address.stats.lastRejectReason && `. The last one: ${address.stats.lastRejectReason}`}
                </dd>
              </div>
            )}
          </dl>
        </>
      )}
      {pending && <p role="status">Setting it up…</p>}
      {(unread || (error && !asking)) && (
        <p role="alert">
          {unread || error}{' '}
          {unread && (
            <wa-button size="small" appearance="outlined" onClick={() => again((n) => n + 1)}>
              Try again
            </wa-button>
          )}
        </p>
      )}
      {!asking && !pending && (busy || said) && <p role="status">{busy ? 'Working…' : said}</p>}
      {mail && !pending && (address || !mail.connected) && (
        <div className="actions">
          {address ? (
            <>
              <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => (clear(), ask('senders'))}>
                Who may send…
              </wa-button>
              <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => (clear(), ask('rotate'))}>
                Get a new address…
              </wa-button>
              <wa-button size="small" appearance="plain" variant="danger" disabled={busy} onClick={() => (clear(), ask('revoke'))}>
                Turn off…
              </wa-button>
            </>
          ) : (
            <wa-button size="small" appearance="outlined" disabled={busy} onClick={start}>
              Get an address…
            </wa-button>
          )}
        </div>
      )}
      {asking === 'senders' && (
        <Senders
          start={address ? address.allowlist : me ? [me] : []}
          anyone={!!address && !address.allowlist.length}
          fresh={!address}
          busy={busy}
          error={error}
          onEdit={clear}
          onSave={(allowlist) => change({ action: 'request', allowlist }, address ? 'Saved.' : 'The address is ready.')}
          onClose={close}
        />
      )}
      {asking === 'rotate' && address && (
        <Confirm
          title="Get a new address?"
          confirm={busy ? 'Working…' : 'Get a new one'}
          disabled={busy}
          onClose={close}
          onConfirm={() => void change({ action: 'rotate', allowlist: address.allowlist }, 'The new address is ready.')}
        >
          <p>Mail to the old one is turned away from then on, so whoever forwards to it needs the new one. What has been filed stays.</p>
          {error && <p role="alert">{error}</p>}
        </Confirm>
      )}
      {asking === 'revoke' && (
        <Confirm
          title={`Turn off email to ${name}?`}
          confirm={busy ? 'Turning off…' : 'Turn off'}
          disabled={busy}
          onClose={close}
          onConfirm={() => void change({ action: 'revoke' }, 'Turned off.')}
        >
          <p>Mail to the address is turned away, and what is still on the way is dropped. What has been filed stays. If you turn it on again, the address is another one.</p>
          {error && <p role="alert">{error}</p>}
        </Confirm>
      )}
    </section>
  );
}

function MailFolder({ space }: { space: Space }) {
  const { data } = useRead(space, reads.folderByPath({ path: 'Mail' }));
  if (!data) return null;
  return (
    <>
      {' · '}
      <SectionLink href={url(space, 'folder', data.id)}>Open Mail</SectionLink>
    </>
  );
}

type SendersProps = { start: string[]; anyone: boolean; fresh: boolean; busy: boolean; error: string; onEdit: () => void; onSave: (allowlist: string[]) => void; onClose: () => void };
function Senders({ start, anyone, fresh, busy, error, onEdit, onSave, onClose }: SendersProps) {
  const [open, setOpen] = useState(anyone);
  const [text, write] = useState(start.join('\n'));
  const list = parseAllowlist(text);
  const wrong = list.filter((entry) => !isSender(entry));
  const many = list.length > MOST_SENDERS;
  const right = open || (list.length > 0 && !wrong.length && !many);
  return (
    <Modal small title={fresh ? 'Get an address' : 'Who may send'} onClose={onClose}>
      <form
        className="sorting-form"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (right && !busy) onSave(open ? [] : list);
        }}
      >
        <fieldset disabled={busy} className="mail-who">
          <legend>Who may send to it</legend>
          <label className="tick">
            <input type="radio" name="who" checked={!open} onChange={() => (setOpen(false), onEdit())} />
            <span>Only these</span>
          </label>
          <label className="tick">
            <input type="radio" name="who" checked={open} onChange={() => (setOpen(true), onEdit())} />
            <span>
              Anyone who knows the address
              <small>Also those who guess it or get it from someone else.</small>
            </span>
          </label>
        </fieldset>
        {!open && (
          <label>
            Senders
            <textarea
              rows={4}
              value={text}
              disabled={busy}
              placeholder={'me@example.com\n@supplier.example'}
              onChange={(e) => {
                write(e.target.value);
                onEdit();
              }}
            />
            <small>One on each line. @supplier.example is anyone there. A sender has to prove it is who it says.</small>
          </label>
        )}
        {!open && wrong.length > 0 && <p role="alert">{`${wrong.join(', ')} ${wrong.length === 1 ? 'is not an address' : 'are not addresses'}, nor @ and a domain.`}</p>}
        {!open && many && <p role="alert">There is room for {MOST_SENDERS}.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <wa-button disabled={busy} onClick={onClose}>
            Cancel
          </wa-button>
          <wa-button variant="brand" type="submit" disabled={busy || !right}>
            {busy ? 'Working…' : fresh ? 'Get an address' : 'Save'}
          </wa-button>
        </div>
      </form>
    </Modal>
  );
}
