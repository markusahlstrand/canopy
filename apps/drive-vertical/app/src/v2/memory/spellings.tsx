import { useState, useContext, type ReactNode } from 'react';
import { compareAddresses, dateOrder, type GraphClaim } from '@canopy/scope-drive/spec/model';
import type { DriveClient } from '../api.generated';
import { reads, useReads, type Space } from '../data';
import { useWrite } from '../documents/write';
import { useLeaveWarning } from '../unsaved';
import { Receipts } from './corrections';
import { dateLabel, label } from './evidence';
import { fileLink } from '../../file-links';

const raw = (c: GraphClaim) => (c.object.kind === 'value' ? c.object.value : '');
type Edit = Parameters<DriveClient['manageAddressAliases']>[0]['edit'];
type Props = { space: Space; anchor: GraphClaim; proposals?: GraphClaim[]; grouped?: boolean };

export function Spellings(props: Props) {
  const [snapshot, open] = useState<Props>();
  const { anchor, proposals, grouped } = props;
  if (!snapshot)
    return (
      <wa-button size="small" onClick={() => open(props)}>
        {grouped ? 'Review spellings' : proposals ? 'Same address' : 'Manage spellings'}
      </wa-button>
    );
  return <Editor {...snapshot} close={() => open(undefined)} />;
}

function Editor({ space, anchor, proposals = [], grouped, close }: Props & { close: () => void }) {
  const group = anchor.addressGroup!;
  const [preferred, set] = useState(group.preferred);
  const [excluded, toggle] = useState<string[]>([]);
  const [confirmed, confirm] = useState('');
  const { run, busy, status } = useWrite(space);
  const remember = useContext(Receipts);
  useLeaveWarning(true);
  const chosen = proposals.filter((c) => c.canWrite !== false && !excluded.includes(c.id));
  const root = grouped ? chosen[0] : anchor;
  const differences = [
    ...new Set([...chosen.map(raw), preferred].flatMap((v) => compareAddresses(raw(anchor), v).differences)),
  ];
  const signature = JSON.stringify([preferred, chosen.map((c) => c.id)]);
  const numbers = (s: string) => JSON.stringify(s.match(/\d+[a-z]?/gi) ?? []);
  const check = [...chosen.map(raw), preferred].some((v) => numbers(v) !== numbers(raw(root ?? anchor)));
  const excludedLabel =
    proposals.some((c) => !chosen.includes(c) && raw(c) === preferred.trim()) &&
    !chosen.some((c) => raw(c) === preferred.trim()) &&
    (grouped || !group.spellings.includes(preferred.trim()));
  const disabled =
    excludedLabel ||
    busy ||
    !preferred.trim() ||
    !root ||
    (proposals.length > 0 && !chosen.length) ||
    (check && confirmed !== signature);
  function save(action: 'link' | 'label' | 'unlink', spelling?: string, earlier = false) {
    if (!root) return;
    const edit: Edit = {
      action,
      anchor: root.id,
      revision: root.addressGroup!.revision,
      preferred,
      spelling,
      earlier,
      confirmDifferences: confirmed === signature,
      sources: chosen.map((c) => ({ id: c.id, expected: c.reviewToken!, revision: c.addressGroup!.revision })),
    };
    void run(
      edit,
      async (client) => {
        const result = await client.manageAddressAliases({ edit });
        if (result.changeId)
          remember({
            space,
            id: result.changeId,
            revision: result.revision,
            message: action === 'unlink' ? 'Spelling unlinked' : 'Address saved',
          });
      },
      close,
    );
  }
  return (
    <div className="panel editor">
      <strong>
        {grouped ? 'Choose sources' : proposals.length ? 'Are these the same address?' : 'Address spellings'} ·{' '}
        {space.site.name}
      </strong>
      <p>Applies to everyone at this address in this space. Documents keep their own wording.</p>
      {!grouped &&
        group.spellings.map((s) => (
          <div key={s}>
            {s}{' '}
            <wa-button size="small" appearance="plain" onClick={() => set(s)}>
              Use spelling
            </wa-button>
            {!proposals.length && group.spellings.length > 1 && (
              <wa-button size="small" disabled={busy} onClick={() => save('unlink', s)}>
                Unlink
              </wa-button>
            )}
          </div>
        ))}
      {!proposals.length && group.spellings.length > 1 && (
        <small>Unlink keeps the facts and sources. Separate values may appear as conflicts again.</small>
      )}
      {proposals.map((c) => (
        <div key={c.id}>
          <label>
            <input
              type="checkbox"
              disabled={busy || c.canWrite === false}
              checked={chosen.includes(c)}
              onChange={(e) => toggle(e.target.checked ? excluded.filter((id) => id !== c.id) : [...excluded, c.id])}
            />
            {raw(c)}
          </label>{' '}
          <div>
            <a href={fileLink(c.fileId, space.site.slug)}>{c.fileName}</a> ·{' '}
            {c.validTime ? dateLabel(c.validTime) : 'Document date unknown'}
          </div>
          {c.quote && <q>{c.quote}</q>}{' '}
          <wa-button size="small" appearance="plain" onClick={() => set(raw(c))}>
            Use spelling
          </wa-button>
        </div>
      ))}
      <fieldset className="fact-form" disabled={busy}>
        <label>
          Preferred spelling
          <input value={preferred} maxLength={400} onChange={(e) => set(e.target.value)} />
        </label>
      </fieldset>
      <small>Anyone who can read a document containing “{raw(root ?? anchor)}” can see a typed label.</small>
      {excludedLabel && <small>Choose a selected spelling or type a new one.</small>}
      {differences.length > 0 && <small>Check differences in {differences.join(', ')}.</small>}
      {check && (
        <label>
          <input
            type="checkbox"
            checked={confirmed === signature}
            onChange={(e) => confirm(e.target.checked ? signature : '')}
          />
          I checked the different numbers and postal codes.
        </label>
      )}
      <div className="actions">
        {grouped && anchor.replaces.length > 0 ? (
          <wa-button disabled={disabled} onClick={() => save('link', undefined, true)}>
            Was true earlier
          </wa-button>
        ) : (
          <wa-button disabled={disabled} onClick={() => save(proposals.length ? 'link' : 'label')}>
            {proposals.length ? 'Confirm same address' : 'Save spelling'}
          </wa-button>
        )}
        <wa-button disabled={busy} onClick={close}>
          Cancel
        </wa-button>
      </div>
      {status}
    </div>
  );
}

function CurrentAddress({ space, proposals }: { space: Space; proposals: GraphClaim[] }) {
  const first = proposals[0]!;
  const entityId = first.subject.kind === 'entity' ? first.subject.entity.id : '';
  const [entity] = useReads(entityId ? [space] : [], reads.graphEntity({ entityId, profile: true, depth: 1 }));
  const current =
    entity?.data?.claims.filter(
      (c) =>
        c.status === 'accepted' &&
        c.predicate === 'address' &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === entityId,
    ) ?? [];
  const anchor = current[0];
  if (
    !anchor?.addressGroup?.canManage ||
    !anchor.editToken ||
    entity?.error ||
    entity?.loading ||
    current.some((c) => c.addressGroup?.revision !== anchor.addressGroup?.revision) ||
    first.replaces.some((v) => !current.some((c) => label(c.object) === v))
  )
    return null;
  return (
    <div>
      <p>Current · {anchor.addressGroup.preferred}</p>
      <Spellings space={space} anchor={anchor} proposals={proposals} />
    </div>
  );
}

export function variantQuestions(space: Space, claims: GraphClaim[], individual: (rows: GraphClaim[]) => ReactNode) {
  const pending = claims.filter(
    (c) => c.addressGroup?.canManage && c.canWrite && c.reviewToken && !c.replacementUnavailable,
  );
  const seen = new Set<string>();
  const questions = pending.map((anchor) => {
    if (seen.has(anchor.id) || anchor.subject.kind !== 'entity') return null;
    const person = anchor.subject.entity;
    const proposals = pending.filter(
      (c) =>
        !seen.has(c.id) &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === person.id &&
        !!c.replaces.length === !!anchor.replaces.length &&
        dateOrder(c.validTime, c.currentValidTime) === dateOrder(anchor.validTime, anchor.currentValidTime) &&
        compareAddresses(raw(c), raw(anchor)).match !== 'different',
    );
    if (new Set(proposals.map(raw)).size < 2) return null;
    proposals.forEach((c) => seen.add(c.id));
    return (
      <section className="panel editor" key={anchor.id}>
        <strong>{person.name} · Are these the same address?</strong>
        <p>{[...new Set(proposals.map(raw))].join(' · ')}</p>
        {!!anchor.replaces.length && <CurrentAddress space={space} proposals={proposals} />}
        <Spellings space={space} anchor={anchor} proposals={proposals} grouped />
        <details>
          <summary>Review individually</summary>
          {individual(proposals)}
        </details>
      </section>
    );
  });
  return { questions, seen };
}

export function Employer({
  space,
  claim,
  profileClaims,
}: {
  space: Space;
  claim: GraphClaim;
  profileClaims?: GraphClaim[];
}) {
  const { run, busy, status } = useWrite(space);
  const [selected, select] = useState<string>();
  const entityId = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
  // Use one snapshot for the employment evidence and the titles it could replace.
  const [profile] = useReads(
    !profileClaims && entityId ? [space] : [],
    reads.graphEntity({ entityId, profile: true, depth: 1 }),
  );
  const claims = profileClaims ?? profile?.data?.claims;
  const jobs =
    claims?.filter(
      (c) =>
        c.fileId === claim.fileId &&
        c.predicate === 'worksFor' &&
        c.status === 'accepted' &&
        (c.versionId === claim.versionId ||
          (c.object.kind === 'entity' && c.object.entity.id === claim.employer?.id)) &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === entityId,
    ) ?? [];
  const current = jobs.find((j) => j.object.kind === 'entity' && j.object.entity.id === claim.employer?.id)?.id ?? '';
  const evidence = jobs.find((j) => j.id === selected);
  const target = evidence?.object.kind === 'entity' ? evidence.object.entity.id : undefined;
  const prior =
    claims?.filter(
      (c) =>
        c.status === 'accepted' &&
        c.predicate === 'jobTitle' &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === entityId &&
        c.employer?.id === target &&
        raw(c) !== raw(claim),
    ) ?? [];
  const blocked =
    busy ||
    !claims ||
    !!profile?.error ||
    profile?.loading ||
    (!!selected && !evidence) ||
    prior.some((c) => !c.editToken);
  function save() {
    if (blocked || selected === undefined) return;
    const input = {
      fileId: claim.fileId,
      edit: {
        action: 'employer' as const,
        claimId: claim.id,
        expected: claim.editToken!,
        evidence: selected || null,
        ...(prior.length ? { replaceTitles: prior.map((c) => ({ id: c.id, expected: c.editToken! })) } : {}),
      },
    };
    void run(
      input,
      (client) => client.correctGraphFact(input),
      () => select(undefined),
    );
  }
  if (profile?.error) return <small>Could not check current titles. Refresh and try again.</small>;
  if (!claims) return <small>Checking current titles…</small>;
  if (!jobs.length && !claim.employer) return <small>Unassigned · Confirm employment in this document first.</small>;
  return (
    <div>
      <label>
        Employer
        <select
          disabled={busy}
          value={selected ?? current}
          onChange={(e) => select(e.target.value === current ? undefined : e.target.value)}
        >
          <option value="">Unassigned</option>
          {jobs
            .filter((c) => c.versionId === claim.versionId || c.id === current)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {label(c.object)}
              </option>
            ))}
        </select>
      </label>
      {selected !== undefined && (
        <>
          {prior.length > 0 && (
            <div>
              <p>Replacing the current title with {raw(claim)} keeps the following evidence in history.</p>
              {prior.map((c) => (
                <p key={c.id}>
                  {raw(c)} · {c.validTime ? dateLabel(c.validTime) : 'Document date unknown'} ·{' '}
                  <a href={fileLink(c.fileId, space.site.slug)}>{c.fileName}</a>
                </p>
              ))}
              {prior.some((c) => !c.editToken) && <small>Write access is required on each source.</small>}
            </div>
          )}
          <wa-button size="small" disabled={blocked} onClick={save}>
            {prior.length ? 'Replace current title' : 'Save employer'}
          </wa-button>
          <wa-button size="small" disabled={busy} onClick={() => select(undefined)}>
            Cancel
          </wa-button>
        </>
      )}
      {status}
    </div>
  );
}
