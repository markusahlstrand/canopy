import { createContext, useContext, useState, type ReactNode } from 'react';
import { navigate } from '../route';
import { groupFacts, keptEarlier, type GraphClaim, type GraphEntity } from '@canopy/scope-drive/spec/model';
import type { DriveClient } from '../api.generated';
import { reads, useRead, type Space } from '../data';
import { useWrite } from '../documents/write';
import { useLeaveWarning } from '../unsaved';
import { ReadError } from '../ui';
import { FactForm } from './fact-form';
import { displayName } from './evidence';

export type Receipt = { space: Space; id: string; message: string } & (
  { fileId: string } | { entityId: string } | { revision: string }
);
export const Receipts = createContext<(r: Receipt) => void>(() => {});
function Undo({ receipt, close }: { receipt: Receipt; close: () => void }) {
  const { space, id, message } = receipt;
  const { run, busy, status } = useWrite(space);
  return (
    <div className="panel">
      <div role="status" className="row undo">
        <span className="grow">
          {message} · {space.site.name}
        </span>
        <wa-button
          size="small"
          appearance="outlined"
          disabled={busy}
          onClick={() =>
            void run(
              { id },
              (client) =>
                'revision' in receipt
                  ? client.manageAddressAliases({ edit: { action: 'undo', changeId: id, revision: receipt.revision } })
                  : 'entityId' in receipt
                    ? client.removeGraphEntity({ entityId: receipt.entityId, expected: id, undo: true })
                    : client.correctGraphFact({ fileId: receipt.fileId, edit: { action: 'undo', groupId: id } }),
              close,
            )
          }
        >
          Undo
        </wa-button>
        <wa-button
          size="small"
          appearance="plain"
          disabled={busy}
          onClick={() => {
            close();
            if ('entityId' in receipt) navigate('/memory');
          }}
        >
          Dismiss
        </wa-button>
      </div>
      {status}
    </div>
  );
}

// Keep undo outside the affected rows. Removing the last source can hide an entire profile.
export function Corrections({
  children,
  missing,
  held,
}: {
  children: ReactNode;
  missing?: boolean;
  /** Receipts kept by the caller, where this can be unmounted with a correction still to be undone. */
  held?: readonly [Receipt[], (change: (all: Receipt[]) => Receipt[]) => void];
}) {
  const own = useState<Receipt[]>([]);
  const [receipts, set] = held ?? own;
  return (
    <Receipts value={(r) => set((all) => [r, ...all])}>
      {receipts.map((r) => (
        <Undo key={r.id} receipt={r} close={() => set((all) => all.filter((item) => item !== r))} />
      ))}
      {receipts.some((r) => 'entityId' in r) || (missing && receipts.length) ? null : children}
    </Receipts>
  );
}

type Edit = Parameters<DriveClient['correctGraphFact']>[0]['edit'];
export function useCorrection(space: Space, fileId: string) {
  const remember = useContext(Receipts);
  const { run, busy, status } = useWrite(space);
  function save(edit: Edit, message: string, close: () => void) {
    const input = { fileId, edit };
    void run(
      input,
      async (client) => {
        const result = await client.correctGraphFact(input);
        if (result.undoId) remember({ space, fileId, id: result.undoId, message });
      },
      close,
    );
  }
  return { save, busy, status };
}

export function EditFact({
  space,
  fileId,
  versionId,
  close,
  stale = false,
  claim,
  about,
}: {
  space: Space;
  fileId: string;
  versionId: string;
  close: () => void;
  stale?: boolean;
  claim?: GraphClaim;
  about?: GraphEntity;
}) {
  const directory = useRead(space, reads.graphEntities({ limit: 500 }));
  const { save, busy, status } = useCorrection(space, fileId);
  useLeaveWarning(true);
  const entities = directory.error ? [] : (directory.data?.entities.map((row) => row.entity) ?? []);
  for (const entity of [
    about,
    ...[claim?.subject, claim?.object].map((n) => (n?.kind === 'entity' ? n.entity : undefined)),
  ])
    if (entity && !entities.some((e) => e.id === entity.id)) entities.push(entity);
  return (
    <div className="fact-editor">
      <small>
        Source · {space.site.name} · {claim?.fileName ?? 'This document'}
      </small>
      <ReadError name="Entities" space={space} error={directory.error} />
      {directory.data?.entities.length === 500 && <small>Showing the first 500 entities.</small>}
      {stale && <p role="alert">This document or its access changed. Cancel and reopen to use the latest version.</p>}
      <FactForm
        entities={entities}
        busy={busy}
        stale={stale}
        cancel={close}
        claim={claim}
        about={about}
        save={(fact) =>
          claim
            ? save(
                { action: 'change', claimId: claim.id, expected: claim.editToken!, versionId, fact },
                'Fact changed',
                close,
              )
            : save({ action: 'add', versionId, fact }, 'Fact added', close)
        }
      />
      {status}
    </div>
  );
}

export function SourceActions({ space, claim, evidence = [] }: { space: Space; claim: GraphClaim; evidence?: readonly GraphClaim[] }) {
  const [editing, set] = useState<{ mode: 'remove' | 'change'; snapshot: GraphClaim }>();
  const { save, busy, status } = useCorrection(space, claim.fileId);
  const close = () => set(undefined);
  if (!claim.editToken || (claim.status === 'superseded' && claim.identifier)) return null;
  const snapshot = editing?.snapshot ?? claim;
  const spelling = snapshot.object.kind === 'value' ? snapshot.object.value : undefined;
  const otherAccepted = snapshot.addressGroup && evidence.some((c) =>
    c.status === 'accepted' && c.object.kind === 'value' && c.object.value !== spelling &&
    c.addressGroup?.revision === snapshot.addressGroup?.revision);
  const identity = { claimId: snapshot.id, expected: snapshot.editToken! };
  if (editing?.mode === 'change')
    return (
      <EditFact
        space={space}
        claim={snapshot}
        fileId={claim.fileId}
        versionId={snapshot.versionId}
        stale={snapshot.editToken !== claim.editToken}
        close={close}
      />
    );
  return (
    <div className="source-actions">
      {keptEarlier(claim) ? (
        <div className="fact-actions">
          <wa-button
            size="small"
            appearance="outlined"
            disabled={busy}
            onClick={() => save({ ...identity, action: 'undoEarlier' }, '', close)}
          >
            Undo “Was true earlier”
          </wa-button>
        </div>
      ) : editing ? (
        <div className="fact-editor">
          <strong>Remove this fact?</strong>
          <div className="remove-choices">
            <div>
              <p>Remove only this source. Other documents can still support or suggest it.</p>
              <wa-button
                size="small"
                appearance="outlined"
                disabled={busy}
                onClick={() => save({ ...identity, action: 'source' }, 'Source removed', close)}
              >
                The document does not say this
              </wa-button>
            </div>
            <div>
              <p>
                {snapshot.predicate === 'jobTitle'
                  ? snapshot.employer
                    ? `Reject this title only at ${displayName(snapshot.employer)} in documents you can read and edit in ${space.site.name}.`
                    : `Reject only unassigned copies of this title in documents you can read and edit in ${space.site.name}.`
                  : snapshot.addressGroup && snapshot.addressGroup.spellings.length > 1 && snapshot.object.kind === 'value'
                    ? `Reject only “${snapshot.object.value}” in documents you can read and edit in ${space.site.name}.${otherAccepted ? ' Other accepted spellings keep the address on this profile.' : ''}`
                    : `Reject this statement on every document you can read and edit in ${space.site.name}. Future matches normally stay rejected.`}
              </p>
              <wa-button
                size="small"
                appearance="outlined"
                variant="danger"
                disabled={busy}
                onClick={() => save({ ...identity, action: 'false' }, 'Statement rejected', close)}
              >
                This is not true
              </wa-button>
            </div>
          </div>
          <small>Removing a current value does not restore an older one.</small>
          <div className="fact-actions">
            <wa-button size="small" appearance="outlined" disabled={busy} onClick={close}>
              Cancel
            </wa-button>
          </div>
        </div>
      ) : (
        <div className="fact-actions">
          {claim.matchUndoId && (
            <wa-button
              size="small"
              appearance="outlined"
              disabled={busy}
              onClick={() => save({ action: 'undo', groupId: claim.matchUndoId! }, '', close)}
            >
              Undo automatic match
            </wa-button>
          )}
          <wa-button size="small" appearance="outlined" onClick={() => set({ mode: 'change', snapshot: claim })}>
            Change
          </wa-button>
          <wa-button size="small" appearance="outlined" onClick={() => set({ mode: 'remove', snapshot: claim })}>
            Remove
          </wa-button>
        </div>
      )}
      {status}
    </div>
  );
}

export function RemoveEntity({
  space,
  entity,
  claims,
  token,
}: {
  space: Space;
  entity: GraphEntity;
  claims: GraphClaim[];
  token: string;
}) {
  const remember = useContext(Receipts);
  const [expected, show] = useState<string>();
  const { run, busy, status } = useWrite(space);
  const active = groupFacts(claims.filter((c) => c.status === 'accepted' || c.status === 'suggested'));
  const relations = active.filter((g) => g.claims[0]?.object.kind === 'entity').length;
  const facts = active.length - relations;
  if (!expected)
    return (
      <div className="fact-actions">
        <wa-button size="small" appearance="outlined" onClick={() => show(token)}>
          Remove from Memory
        </wa-button>
      </div>
    );
  const input = { entityId: entity.id, expected };
  return (
    <div className="fact-editor">
      <strong>
        Remove {displayName(entity)} from {space.site.name}?
      </strong>
      <p>
        You can see {facts} {facts === 1 ? 'fact' : 'facts'} and {relations}{' '}
        {relations === 1 ? 'relation' : 'relations'}. This hides the entire profile, its aliases, history and links from
        other profiles across this space, including evidence you may not see.
      </p>
      <p>
        Documents stay untouched. Extraction will skip this entity until you undo. You can also add a new profile by
        hand.
      </p>
      {token !== expected && <p role="alert">The facts changed. Cancel and review them again.</p>}
      <div className="fact-actions">
        <wa-button
          size="small"
          variant="danger"
          disabled={busy || token !== expected}
          onClick={() =>
            void run(
              input,
              async (client) => {
                const result = await client.removeGraphEntity(input);
                if (result.undoId)
                  remember({ space, entityId: entity.id, id: result.undoId, message: 'Removed from Memory' });
              },
              () => show(undefined),
            )
          }
        >
          Remove from Memory
        </wa-button>
        <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => show(undefined)}>
          Cancel
        </wa-button>
      </div>
      {status}
    </div>
  );
}

/**
 * A fact accepted automatically: confirm it as a person's, or put it back as a suggestion, after
 * which it is never accepted automatically again.
 */
export function NotAutomatic({ space, claim }: { space: Space; claim: GraphClaim }) {
  const { save, busy, status: saving } = useCorrection(space, claim.fileId);
  return (
    <div className="row">
      <wa-button size="small" appearance="outlined" disabled={busy}
        onClick={() => save({ action: 'confirmAutomatic', claimId: claim.id, expected: claim.editToken! }, 'Confirmed', () => {})}>
        Confirm it
      </wa-button>
      <wa-button size="small" appearance="outlined" disabled={busy}
        onClick={() => save({ action: 'notAutomatic', claimId: claim.id, expected: claim.editToken! }, 'Back to a suggestion', () => {})}>
        Make it a suggestion again
      </wa-button>
      {saving}
    </div>
  );
}
