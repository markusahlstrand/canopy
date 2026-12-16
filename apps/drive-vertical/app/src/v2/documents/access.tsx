import { useState } from 'react';
import { ROOT_FOLDER_ID as root, sharesByPerson, type Share, type PersonShare } from '../../api';
import { useRead, reads, type Space } from '../data';
import { ReadError } from '../ui';
import { useWrite } from './write';

type Props = { space: Space; id: string };
const label = (p: { name: string | null; email: string | null; principal: string }) =>
  [p.name, p.email].filter(Boolean).join(' · ') || p.principal;
const level = (p: PersonShare) => (p.level === 'manage' ? 'Edit and share' : 'Edit');
export function Access(props: Props & { inherited?: boolean }) {
  const [open, set] = useState(false);
  return (
    <details className="panel" onToggle={(e) => set(e.currentTarget.open)}>
      <summary>Who has access?</summary>
      {open && (
        <>
          <p>
            {props.space.site.name} · Space roles still apply. This list covers folder grants. People with space-wide
            roles may also have access.
          </p>
          <Grants {...props} />
          <a href={'/?site=' + encodeURIComponent(props.space.site.slug)}>Manage space members and invitations in v1</a>
        </>
      )}
    </details>
  );
}
function Grants({ space, id, inherited = false }: Props & { inherited?: boolean }) {
  const { data, error } = useRead(space, reads.getFolder({ folderId: id }));
  if (id === root) return null;
  if (!data) return <ReadError name="Inherited access" space={space} error={error} />;
  return (
    <>
      {data.canManage && !error ? (
        <FolderGrants space={space} id={id} path={data.path} inherited={inherited} />
      ) : (
        <p>Grants on {data.name} are unavailable. Only managers can see them.</p>
      )}
      {data.parent_id && data.parent_id !== id && <Grants space={space} id={data.parent_id} inherited />}
    </>
  );
}
function FolderGrants({ space, id, path, inherited }: Props & { path: string; inherited: boolean }) {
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
          <Manage id={id} space={space} path={path} shares={data.shares} />
        ))}
    </div>
  );
}
function Audience({ shares }: { shares: Share[] }) {
  return shares.length ? (
    <>
      {sharesByPerson(shares).map((p) => (
        <p key={p.principal}>
          {label(p)} · {level(p)}
        </p>
      ))}
    </>
  ) : (
    <small>No folder grants</small>
  );
}
function Manage({ space, id, path, shares }: Props & { path: string; shares: Share[] }) {
  const people = useRead(space, reads.listPeople({}));
  const { busy, run, status } = useWrite(space);
  const [selected, pick] = useState('');
  const [manage, set] = useState(false);
  const [remove, withdraw] = useState('');
  const roster = people.error ? [] : (people.data?.people.filter((p) => p.principal !== space.viewer) ?? []);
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
        } else if (member?.level === 'manage' && !manage) {
          await client.unshareFolder({ ...input, permission: 'drive:manage' });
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
            {label(p)} · {level(p)}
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
      <ReadError name="People" space={space} error={people.error} />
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
              disabled={busy || (!remove && !!member && (member.level === 'manage') === manage)}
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
