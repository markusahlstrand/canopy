import { useState, useContext, type ReactNode } from 'react';
import { compareAddresses, dateOrder, reviewOptions, type GraphClaim } from '@canopy/scope-drive/spec/model';
import type { DriveClient } from '../api.generated';
import { reads, useReads, type Space } from '../data';
import { useWrite } from '../documents/write';
import { useLeaveWarning } from '../unsaved';
import { Receipts } from './corrections';
import { dateLabel, label } from './evidence';
import { claimSource, DocLink } from '../document-panel/context';
import { ReadError } from '../ui';

const raw = (c: GraphClaim) => (c.object.kind === 'value' ? c.object.value : '');
type Edit = Parameters<DriveClient['manageAddressAliases']>[0]['edit'];
type Props = { space: Space; anchor: GraphClaim; proposals?: GraphClaim[]; grouped?: boolean };

// A missing live anchor prevents opening a new form. An open editor retains
// its reviewed snapshot, draft and retry key across transient read failures.
export function Spellings(props: Omit<Props, 'anchor'> & { anchor?: GraphClaim }) {
  const [snapshot, open] = useState<Props>();
  const { anchor, proposals, grouped } = props;
  if (!snapshot)
    return anchor ? (
      <wa-button size="small" onClick={() => open({ ...props, anchor })}>
        {grouped && anchor.status === 'accepted' ? 'Link spellings' : grouped ? 'Review spellings' : proposals ? 'Same address' : 'Manage spellings'}
      </wa-button>
    ) : null;
  return <Editor {...snapshot} close={() => open(undefined)} />;
}

function Editor({ space, anchor, proposals = [], grouped, close }: Props & { close: () => void }) {
  const group = anchor.addressGroup!;
  const relink = grouped && anchor.status === 'accepted';
  const [custom, set] = useState<string>();
  const [excluded, toggle] = useState<string[]>(() => relink && proposals.length > 2 ? proposals.map((c) => c.id) : []);
  const [confirmed, confirm] = useState('');
  const { run, busy, status } = useWrite(space);
  const remember = useContext(Receipts);
  useLeaveWarning(true);
  const chosen = proposals.filter((c) => c.canWrite !== false && !excluded.includes(c.id));
  const root = grouped ? chosen[0] : anchor;
  const preferred = relink && !root ? '' : custom ?? (relink ? root!.addressGroup!.preferred : group.preferred);
  const differences = [
    ...new Set([...chosen.map(raw), preferred].flatMap((v) => compareAddresses(raw(root ?? anchor), v).differences)),
  ];
  const signature = JSON.stringify([preferred, chosen.map((c) => c.id)]);
  const numbers = (s: string) => JSON.stringify(s.match(/\d+[a-z]?/gi) ?? []);
  const check = [...chosen.map(raw), preferred].some((v) => numbers(v) !== numbers(raw(root ?? anchor)));
  const matchesLabel = (c: GraphClaim) =>
    relink
      ? c.addressGroup!.preferred === preferred.trim() || c.addressGroup!.spellings.includes(preferred.trim())
      : raw(c) === preferred.trim();
  const excludedLabel =
    proposals.some((c) => !chosen.includes(c) && matchesLabel(c)) &&
    !chosen.some(matchesLabel) &&
    (grouped || !group.spellings.includes(preferred.trim()));
  const disabled =
    excludedLabel ||
    busy ||
    !preferred.trim() ||
    !root ||
    (proposals.length > 0 && !chosen.length) ||
    (relink && (chosen.length < 2 || chosen.length > 100)) ||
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
            message: action === 'unlink' ? 'Spelling unlinked' : earlier ? 'Address kept in history' : 'Address saved',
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
      {relink && <p>Choose the accepted spellings to link. Each keeps its sources.</p>}
      {relink && chosen.length > 100 && <small>Choose at most 100 spellings at a time.</small>}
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
            {relink ? c.addressGroup!.spellings.join(' · ') : raw(c)}
          </label>{' '}
          <div>
            <DocLink space={space} source={claimSource(c)}>
              {c.fileName}
            </DocLink> ·{' '}
            {c.validTime ? dateLabel(c.validTime) : 'Document date unknown'}
            {c.canWrite === false && ' · Read only'}
          </div>
          {c.quote && <q>{c.quote}</q>}{' '}
          <wa-button size="small" appearance="plain" disabled={relink && !chosen.includes(c)} onClick={() => set(raw(c))}>
            Use spelling
          </wa-button>
        </div>
      ))}
      <fieldset className="fact-form" disabled={busy}>
        <label>
          Preferred spelling
          <input disabled={relink && !root} value={preferred} maxLength={400} onChange={(e) => set(e.target.value)} />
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
        {(!grouped || !anchor.replaces.length) && (
          <wa-button disabled={disabled} onClick={() => save(proposals.length ? 'link' : 'label')}>
            {proposals.length ? 'Confirm same address' : 'Save spelling'}
          </wa-button>
        )}
        {grouped && !relink && chosen.length > 0 && chosen.every(c => reviewOptions(c).earlier) && (
          <wa-button disabled={disabled} onClick={() => save('link', undefined, true)}>
            Was true earlier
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

function CurrentAddress({ space, proposals, stale }: { space: Space; proposals: GraphClaim[]; stale: boolean }) {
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
    entity?.loading ||
    current.some((c) => c.addressGroup?.revision !== anchor.addressGroup?.revision) ||
    first.replaces.some((v) => !current.some((c) => label(c.object) === v))
  )
    return null;
  return (
    <div>
      <p>Current · {anchor.addressGroup.preferred}</p>
      <ReadError name="Current evidence" space={space} error={entity?.error} />
      <Spellings space={space} anchor={stale || entity?.error ? undefined : anchor} proposals={proposals} />
    </div>
  );
}

export function variantQuestions(space: Space, claims: GraphClaim[], individual: (rows: GraphClaim[]) => ReactNode, stale = false) {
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
        {!!anchor.replaces.length && <CurrentAddress space={space} proposals={proposals} stale={stale} />}
        <Spellings space={space} anchor={stale ? undefined : anchor} proposals={proposals} grouped />
        <details>
          <summary>Review individually</summary>
          {individual(proposals)}
        </details>
      </section>
    );
  });
  return { questions, seen };
}
