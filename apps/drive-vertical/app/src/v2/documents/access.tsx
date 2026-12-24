import { useEffect, useState } from 'react';
import { ROOT_FOLDER_ID as root, sharesByPerson, type Share, type PersonShare } from '../../api';
import { useRead, reads, type Space } from '../data';
import { Loading, ReadError, SectionLink, SidePanel } from '../ui';
import { useWrite } from './write';

type Props = { space: Space; id: string; /** Told when an access write starts and settles. */ onBusy?: (busy: boolean) => void };
const label = (p: { name: string | null; email: string | null; principal: string }) =>
  [p.name, p.email].filter(Boolean).join(' · ') || p.principal;
const edits = (shares: Share[], principal: string) =>
  shares.some((s) => s.principal === principal && s.permission === 'drive:write');
const level = (p: PersonShare, shares: Share[]) =>
  p.level !== 'manage' ? 'Edit' : edits(shares, p.principal) ? 'Edit and share' : 'Share only';
export function Access(props: Props & { inherited?: boolean }) {
  const [open, set] = useState(false);
  return (
    <details className="panel" onToggle={(e) => set(e.currentTarget.open)}>
      <summary>Who has access?</summary>
      {open && (
        <>
          <SpaceAudience {...props} />
        </>
      )}
    </details>
  );
}
/** Who can see this folder, in a panel: inherited grants, direct grants, and the controls to change them. */
export function AccessPanel({ space, id, onClose }: Props & { onClose: () => void }) {
  // Closing during a write would leave its answer, and its error, with nobody.
  const [busy, setBusy] = useState(false);
  return (
    <SidePanel title="Who has access?" onClose={busy ? () => {} : onClose}>
      <SpaceAudience space={space} id={id} onBusy={setBusy} />
    </SidePanel>
  );
}
function SpaceAudience(props: Props & { inherited?: boolean }) {
  const { space } = props;
  const access = useRead(space, reads.peopleAccess());
  const people = useRead(space, reads.listPeople({}));
  return (
    <>
      <p>
        <strong>{space.site.name}</strong>
        {access.data &&
          !access.error &&
          (access.data.canManage ? ' · You manage this space.' : ' · You can read this space.')}
      </p>
      <ReadError name="Space access" space={space} error={access.error} />
      <p>
        Everyone in the space can see its folders.{' '}
        {access.data?.canManage && <SectionLink href={'/settings/spaces/' + encodeURIComponent(space.site.slug)}>See who is in {space.site.name}</SectionLink>}
      </p>
      <ReadError name="People" space={space} error={people.error} />
      {people.data && !people.error && (
        <details>
          <summary>People seen in this space ({people.data.people.length})</summary>
          <small>This directory records sign-ins. It cannot confirm current access and may omit members.</small>
          {people.data.people.map((person) => (
            <p key={person.principal}>{label(person)}</p>
          ))}
        </details>
      )}
      <Grants {...props} people={people.error ? [] : (people.data?.people ?? [])} />
    </>
  );
}
type WithPeople = Props & { people: import('../api.generated').Person[] };
function Grants({ space, id, people, inherited = false, onBusy }: WithPeople & { inherited?: boolean }) {
  const { data, error, cached } = useRead(space, reads.getFolder({ folderId: id }));
  if (id === root) return null;
  // This browser's copy does not know who manages what: that is for the space to say.
  if (!data || cached !== undefined)
    return error ? (
      <ReadError name="Inherited access" space={space} error={error} />
    ) : (
      <Loading as="rows" rows={1}>Loading folder grants…</Loading>
    );
  return (
    <>
      {data.canManage && !error ? (
        <FolderGrants people={people} space={space} id={id} path={data.path} inherited={inherited} onBusy={onBusy} />
      ) : (
        <p>Grants on {data.name} are unavailable. Only managers can see them.</p>
      )}
      {data.parent_id && data.parent_id !== id && (
        <Grants people={people} space={space} id={data.parent_id} inherited />
      )}
    </>
  );
}
function FolderGrants({ space, id, path, inherited, people, onBusy }: WithPeople & { path: string; inherited: boolean }) {
  const { data, error } = useRead(space, reads.listFolderShares({ folderId: id }));
  return (
    <div className="editor">
      <strong>
        {inherited ? 'Inherited from' : 'Direct on'} {path}
      </strong>
      <ReadError space={space} error={error} name="Folder access" />
      {data &&
        !error &&
        (inherited ? (
          <Audience shares={data.shares} />
        ) : (
          <Manage people={people} id={id} space={space} path={path} shares={data.shares} onBusy={onBusy} />
        ))}
    </div>
  );
}
function Audience({ shares }: { shares: Share[] }) {
  return shares.length ? (
    <>
      {sharesByPerson(shares).map((p) => (
        <p key={p.principal}>
          {label(p)} · {level(p, shares)}
        </p>
      ))}
    </>
  ) : (
    <small>No folder grants</small>
  );
}
function Manage({ space, id, path, shares, people, onBusy }: WithPeople & { path: string; shares: Share[] }) {
  const { busy, run, status } = useWrite(space);
  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  const [selected, pick] = useState('');
  const [manage, set] = useState(false);
  const [remove, withdraw] = useState('');
  const roster = people.filter((p) => p.principal !== space.viewer);
  const current = sharesByPerson(shares);
  const target = remove ? current.find((p) => p.principal === remove) : roster.find((p) => p.principal === selected);
  const member = target && current.find((p) => p.principal === target.principal);
  function save() {
    if (!target) return;
    const principal = target.principal;
    const input = { folderId: id, principal };
    // Each permission is independent. A second operation needs its own key.
    void run(
      [id, principal, manage, remove],
      async (client) => {
        if (remove) {
          await client.unshareFolder({ ...input, permission: 'drive:manage' });
          await space.client(crypto.randomUUID()).unshareFolder({ ...input, permission: 'drive:write' });
        } else if (member?.level === 'manage') {
          // A manage-only grant confers no write rights. Secure edit access
          // before attempting a downgrade so refusal cannot remove access.
          const needsWrite = !edits(shares, principal);
          if (needsWrite) await client.shareFolder({ ...input, permission: 'drive:write' });
          if (!manage)
            await (needsWrite ? space.client(crypto.randomUUID()) : client).unshareFolder({
              ...input,
              permission: 'drive:manage',
            });
        } else {
          await client.shareFolder({ ...input, permission: 'drive:write' });
          if (manage)
            try {
              await space.client(crypto.randomUUID()).shareFolder({ ...input, permission: 'drive:manage' });
            } catch (e) {
              throw Error(
                'Edit was granted. Sharing permission failed. ' + (e instanceof Error ? e.message : String(e)),
              );
            }
        }
      },
      () => {
        pick('');
        withdraw('');
        set(false);
      },
    );
  }
  return (
    <>
      {current.map((p) => (
        <div className="tools" key={p.principal}>
          <span>
            {label(p)} · {level(p, shares)}
          </span>
          {space.viewer && p.principal !== space.viewer && (
            <wa-button
              disabled={busy}
              onClick={() => {
                withdraw(p.principal);
                pick('');
              }}
            >
              Remove
            </wa-button>
          )}
        </div>
      ))}
      {!current.length && <small>No direct grants</small>}
      {status}

      {space.viewer && roster.length > 0 && (
        <>
          <label>
            Share folder with
            <select
              value={selected}
              disabled={busy}
              onChange={(e) => {
                withdraw('');
                pick(e.target.value);
                set(false);
              }}
            >
              <option value="">Choose a person</option>
              {roster.map((p) => (
                <option key={p.principal} value={p.principal}>
                  {label(p)}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <label>
              Permission
              <select
                value={manage ? 'manage' : 'edit'}
                disabled={busy}
                onChange={(e) => set(e.target.value === 'manage')}
              >
                <option value="edit">Can edit</option>
                <option value="manage">Can edit and share</option>
              </select>
            </label>
          )}
        </>
      )}
      {target && (
        <>
          <strong>
            {space.site.name} / {path} and its contents
          </strong>
          <p>
            {label(target)} · {remove ? 'Remove direct access' : manage ? 'Can edit and share' : 'Can edit'}. Other
            grants and inherited permissions remain.
          </p>
          <div>
            <wa-button
              disabled={
                busy ||
                (!remove && !!member && edits(shares, member.principal) && (member.level === 'manage') === manage)
              }
              onClick={save}
            >
              {remove ? 'Confirm removal' : 'Save access'}
            </wa-button>{' '}
            <wa-button
              disabled={busy}
              onClick={() => {
                pick('');
                withdraw('');
              }}
            >
              Cancel
            </wa-button>
          </div>
        </>
      )}
    </>
  );
}
