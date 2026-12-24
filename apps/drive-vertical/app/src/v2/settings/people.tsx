import { useEffect, useRef, useState } from 'react';
import { Check, Copy, UserPlus } from 'lucide-react';
import { ApiError, createInvite, listInvites, listMembers, removePerson, revokeInvite, setMemberRole, type Invite, type Member } from '../../api';
import { holdReload } from '../../updated';
import { useActive, type Space } from '../data';
import { Menu, type MenuItem } from '../menu';
import { Confirm, Loading, Modal } from '../ui';
import { stillThere } from './space';
import { why } from './why';

/** What a role is called, and what it lets someone do. Those of older spaces read like today's viewers. */
const ROLES: Record<string, [string, string]> = {
  owner: ['Owner', 'Everything, and who is in the space'],
  editor: ['Can edit', 'Read, add and change'],
  viewer: ['Can view', 'Read only'],
  member: ['Can view', 'Read only'],
};
export const roleName = (role: string | null) => (role === null ? 'Only what is shared' : (ROLES[role]?.[0] ?? role));
const nameOf = (m: Pick<Member, 'name' | 'email'>) => m.name || m.email || 'Someone without a name';
const initials = (name: string) => {
  const words = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words.at(-1)![0] : '')).toUpperCase();
};
type Roster = { members: Member[]; roles: string[]; invites: Invite[] };

async function read(slug: string): Promise<Roster> {
  const [{ members, roles }, { invites }] = await Promise.all([listMembers(slug), listInvites(slug)]);
  // Accepted between the two answers, somebody would be on the list twice.
  // An older space has two that let someone read: one name, one choice.
  return { members, roles: roles.filter((r) => r !== 'member' || !roles.includes('viewer')), invites: invites.filter((i) => !members.some((m) => m.principal === i.principal)) };
}

/** Who is in the space, what each may do, and the invitations nobody has used yet. Only for who manages it. */
export function People({ space }: { space: Space }) {
  const { slug, name } = space.site;
  const active = useActive();
  const [roster, set] = useState<Roster>();
  const [unread, setUnread] = useState('');
  const [busy, setBusy] = useState('');
  const [error, fail] = useState('');
  const [inviting, invite] = useState(false);
  const [leaving, remove] = useState<Member>();
  const asked = useRef(0);
  const load = async () => {
    const turn = ++asked.current;
    try {
      const now = await read(slug);
      if (turn !== asked.current) return;
      set(now);
      setUnread('');
    } catch (e) {
      if (turn === asked.current) setUnread(why(e));
    }
  };
  useEffect(() => {
    if (active) void load();
    return () => void asked.current++;
  }, [active, slug]);

  /** One change at a time. What is shown afterwards is what the space says, also when it said no. */
  const change = async (who: string, task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(who);
    fail('');
    const letGo = holdReload();
    try {
      await stillThere(slug);
      await task();
    } catch (e) {
      fail(why(e));
    } finally {
      await load();
      // What someone may do is kept with the folders they see, and with who has access to them.
      space.refresh();
      letGo();
      setBusy('');
    }
  };

  return (
    <section aria-labelledby="space-people" className="panel space-people">
      <div className="people-head">
        <h3 id="space-people">People</h3>
        <wa-button size="small" appearance="outlined" disabled={!roster?.roles.length || !!busy} onClick={() => invite(true)}>
          <UserPlus slot="start" size={16} aria-hidden />
          Invite
        </wa-button>
      </div>
      {error && <p role="alert">{error}</p>}
      {unread && (
        <p role="alert">
          {unread}{' '}
          <wa-button size="small" onClick={() => void load()}>
            Retry
          </wa-button>
        </p>
      )}
      {!roster && !unread && <Loading as="rows" rows={2}>Loading who is in the space…</Loading>}
      {roster && (
        <ul aria-busy={!!busy}>
          {roster.members.map((m) => (
            <li key={m.principal} data-busy={busy === m.principal || undefined}>
              <Face name={nameOf(m)} />
              <div>
                <strong>
                  {nameOf(m)}
                  {m.you && <span className="you">You</span>}
                </strong>
                {m.name && m.email && <small>{m.email}</small>}
              </div>
              <Role
                member={m}
                roles={roster.roles}
                disabled={!!busy}
                onRole={(role) => void change(m.principal, () => setMemberRole(m.principal, role, slug))}
                onRemove={() => remove(m)}
              />
            </li>
          ))}
          {roster.invites.map((i) => (
            <li key={i.principal} className="invited" data-busy={busy === i.principal || undefined}>
              <Face name={i.email ?? '?'} />
              <div>
                <strong>{i.email ?? 'Anyone with the link'}</strong>
                <small>Invited, not here yet · {roleName(i.roleKey)}</small>
              </div>
              <wa-button size="small" appearance="plain" disabled={!!busy} onClick={() => void change(i.principal, () => revokeInvite(i.principal, slug))}>
                Withdraw<span className="wa-visually-hidden"> the invitation for {i.email ?? 'anyone with the link'}</span>
              </wa-button>
            </li>
          ))}
        </ul>
      )}
      {roster && roster.members.length < 2 && !roster.invites.length && <p className="muted">Only you, so far.</p>}
      {inviting && roster && <InvitePeople space={space} roles={roster.roles} onClose={() => invite(false)} onInvited={() => void load()} />}
      {leaving && (
        <Confirm
          title={`Remove ${nameOf(leaving)} from ${name}?`}
          confirm="Remove"
          disabled={!!busy}
          onClose={() => remove(undefined)}
          onConfirm={() => {
            remove(undefined);
            void change(leaving.principal, () => removePerson(leaving.principal, slug));
          }}
        >
          <p>They lose the space and everything shared with them in it, at once. What they have added stays.</p>
        </Confirm>
      )}
    </section>
  );
}

const Face = ({ name }: { name: string }) => (
  <span className="face" aria-hidden>
    {initials(name)}
  </span>
);

function Role({ member, roles, disabled, onRole, onRemove }: { member: Member; roles: string[]; disabled: boolean; onRole: (role: string) => void; onRemove: () => void }) {
  const now = roleName(member.role);
  if (!member.canChange) return <span className="role">{member.ownerOfRecord ? 'Owner' : now}</span>;
  const items: MenuItem[] = [
    ...roles.map((role) => ({ value: role, label: roleName(role), checked: roleName(role) === now })),
    { value: '', label: 'Remove from space…', danger: true, divided: true },
  ];
  return (
    <Menu
      caret
      size="small"
      appearance="plain"
      className="role"
      about={nameOf(member)}
      // An empty value is what the menu says when nothing was chosen, so removal has a name of its own.
      items={items.map((i) => ({ ...i, value: i.value || 'remove', disabled }))}
      onSelect={(value) => (value === 'remove' ? onRemove() : value && roleName(value) !== now && onRole(value))}
    >
      {now}
      <span className="wa-visually-hidden"> · {nameOf(member)}</span>
    </Menu>
  );
}

/** Canopy sends nothing: it makes a link, shown this once, for whoever invites to pass on. */
function InvitePeople({ space, roles, onClose, onInvited }: { space: Space; roles: string[]; onClose: () => void; onInvited: () => void }) {
  const { slug, name } = space.site;
  const [email, setEmail] = useState('');
  const [role, setRole] = useState(() => roles.find((r) => roleName(r) === 'Can view') ?? roles[0]!);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [made, setMade] = useState<{ url: string; email: string | null }>();
  const [copied, setCopied] = useState<boolean>();
  const field = useRef<HTMLInputElement>(null);
  const send = async () => {
    setBusy(true);
    fail('');
    const letGo = holdReload();
    try {
      await stillThere(slug);
      const { acceptUrl, email: to } = await createInvite(role, email.trim() || undefined, slug);
      setMade({ url: acceptUrl, email: to });
      onInvited();
    } catch (e) {
      fail(e instanceof ApiError && e.status === 409 ? `${email.trim()} is invited already. Withdraw that invitation first to make a new link.` : why(e));
    } finally {
      letGo();
      setBusy(false);
    }
  };
  // The link is gone once this is closed, so a reload for a new version waits until then.
  useEffect(() => (made ? holdReload() : undefined), [made]);
  if (made)
    return (
      <Modal title={`Invite to ${name}`} onClose={onClose}>
        <div className="invite">
          <p>
            Send this link to {made.email ?? 'the person you invite'}. Canopy does not send it for you, and shows it only now.
          </p>
          <div className="tools">
            <input ref={field} type="text" readOnly aria-label="Invitation link" value={made.url} onFocus={(e) => e.currentTarget.select()} />
            <wa-button
              variant="brand"
              onClick={() =>
                void navigator.clipboard.writeText(made.url).then(
                  () => setCopied(true),
                  () => {
                    setCopied(false);
                    field.current?.focus();
                  },
                )
              }
            >
              {copied ? <Check slot="start" size={16} aria-hidden /> : <Copy slot="start" size={16} aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </wa-button>
          </div>
          {copied === false && <p role="alert">It could not be copied. It is selected: copy it yourself.</p>}
          <p className="muted">
            It works once, for two weeks. {made.email ? `Only someone who signs in as ${made.email} can use it.` : 'Whoever has it can use it, so send it only to them.'}
          </p>
          <div className="dialog-actions">
            <wa-button onClick={onClose}>Done</wa-button>
          </div>
        </div>
      </Modal>
    );
  return (
    <Modal title={`Invite to ${name}`} onClose={() => !busy && onClose()}>
      <form
        className="invite"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void send();
        }}
      >
        <label>
          Email
          <input type="email" autoFocus autoComplete="off" placeholder="name@example.com" value={email} disabled={busy} onChange={(e) => setEmail(e.currentTarget.value)} />
          <small>They must sign in with this address. Leave it out, and whoever has the link can join.</small>
        </label>
        <fieldset disabled={busy}>
          <legend>What they may do</legend>
          {roles.map((r) => (
            <label key={r}>
              <input type="radio" name="role" checked={r === role} onChange={() => setRole(r)} />
              <span>
                {roleName(r)}
                <small>{ROLES[r]?.[1]}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <wa-button disabled={busy} onClick={onClose}>
            Cancel
          </wa-button>
          <wa-button type="submit" variant="brand" disabled={busy}>
            {busy ? 'Making the link…' : 'Make a link'}
          </wa-button>
        </div>
      </form>
    </Modal>
  );
}
