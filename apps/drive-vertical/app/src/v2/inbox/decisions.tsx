import { Identifier } from '../memory/identifier';
import { localDateOf, shortDate } from '../../schedule-dates';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  type GraphDecision,
  reviewOptions,
  predicateById,
  reviewGroups,
  reviewSelection,
} from '@canopy/scope-drive/spec/model';
import type { DriveClient } from '../api.generated';
import { reads, useActive, useRead, useReads, type Space } from '../data';
import { Confirm, Empty, Loading, ReadError, SectionLink, SpaceLabel } from '../ui';
import {
  decide,
  outcome,
  outstanding,
  proposals,
  reason,
  subscribe,
  type Decision,
  type Page,
  type Proposal,
} from './approvals';
import { claimSource, DocLink } from '../document-panel/context';
import { useCurrentEvidence } from '../memory/current-evidence';
import { Spellings } from '../memory/spellings';
import './style.css';

type Props = { visible: Space[]; limit?: number; addressReview?: boolean; /** Only this flow's proposals. */ flow?: string; /** Told how many there are, once that is known. */ onCount?: (n: number) => void };
type Claim = Awaited<ReturnType<DriveClient['graphSuggestions']>>['claims'][number];
const evidence = (site: string, file: string) => '/v1?' + new URLSearchParams({ site, file });
const label = (n: Claim['subject']) =>
  n.kind === 'entity' ? n.entity.name : n.kind === 'document' ? n.name : n.display;

type SuggestionProps = { space: Space; group: Claim[]; addressReview?: boolean; stale?: boolean };

function AddressChoice({ space, group, stale }: SuggestionProps) {
  const { address, entity } = useCurrentEvidence(space, group[0]!, group);
  return (
    <>
      <ReadError name="Current evidence" space={space} error={entity?.error} />
      {!entity?.denied && <Spellings space={space} anchor={stale ? undefined : address} proposals={group} />}
    </>
  );
}

function Suggestion({ space, group, addressReview, stale }: SuggestionProps) {
  const claim = group[0]!;
  const options = reviewOptions(claim);
  const address = addressReview && claim.predicate === 'address' && options.conflict;
  const repeated = group.length > 1;
  const selection = reviewSelection(group);
  const { fileId, id } = claim;
  const access = useRead(space, reads.fileGraph({ fileId }));
  const blocked = !!access.error || !!stale;
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit(decision: GraphDecision) {
    if (blocked || busy.current || !(repeated ? selection : access.data?.canWrite)) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      await space.client(crypto.randomUUID()).decideGraphClaims({
        ...(selection ?? { fileId, claimIds: [id] }),
        decision,
        ...(decision === 'accept' && options.conflict && selection ? { replaceCurrent: true } : {}),
      });
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  const earlier = options.earlier && (
    <wa-button
      size="small"
      variant={options.recommendEarlier ? 'brand' : 'neutral'}
      disabled={blocked || saving || !!claim.replacementUnavailable || !selection}
      onClick={() => submit('earlier')}
    >
      Was true earlier
    </wa-button>
  );
  const acceptFirst = !options.recommendEarlier;
  const accept = (
    <wa-button
      variant={options.recommendAccept ? 'brand' : 'neutral'}
      size="small"
      disabled={blocked || saving || !!claim.identifier || !!claim.replacementUnavailable || (options.earlier && !selection)}
      onClick={() => submit('accept')}
    >
      {options.conflict && selection ? 'Replace current' : 'Accept'}
    </wa-button>
  );
  if (access.error && (!access.data || !address))
    return <ReadError name="Suggestion" space={space} error={access.error} />;
  if (access.data && !access.data.claims.some((c) => c.id === id && c.status === 'suggested')) return null;
  return (
    <div className="row">
      <div className="grow">
        <SpaceLabel space={space} /> <small>· Suggested fact {repeated && '· ' + group.length + ' documents'}</small>
        <div>
          {label(claim.subject)} {predicateById(claim.predicate)?.label ?? claim.predicate} {label(claim.object)}
        </div>
        {options.earlier && !options.conflict && !claim.replacementUnavailable && (
          <small>“Was true earlier” saves this in history without setting a current value.</small>
        )}
        {claim.replacementUnavailable && <small>Current evidence unavailable.</small>}
        {options.conflict && (
          <div>
            {address ? (
              <>Current address · {claim.replaces.join(', ')}. Use “Replace current” for a different address.</>
            ) : (
              <>Accepting replaces {[...new Set(claim.replaces)].join(', ')}.</>
            )}
          </div>
        )}
        {options.conflict && (
          <small>
            Current document · {claim.currentValidTime ?? 'date unknown'}
            {address && claim.currentDocuments ? ' · ' : ''}
          </small>
        )}
        {claim.currentDocuments && claim.subject.kind === 'entity' && (
          <a href={'/memory/entity?' + new URLSearchParams({ space: space.site.slug, id: claim.subject.entity.id })}>
            {claim.currentDocuments} {claim.currentDocuments === 1 ? 'document' : 'documents'}
          </a>
        )}
        {group.map((source) => (
          <div key={source.id}>
            {source.quote && !predicateById(source.predicate)?.sensitive && <small>“{source.quote}” </small>}
            <DocLink space={space} source={claimSource(source)} sources={group.map(claimSource)}>
              {source.fileName || 'Open evidence'}
            </DocLink>
            {(options.conflict || options.earlier) && <small> · {source.validTime ?? 'date unknown'}</small>}
            {source.canWrite === false && <small> · Read only</small>}
          </div>
        ))}
        {repeated && selection && selection.claimIds.length < group.length && (
          <small>Only writable documents will change.</small>
        )}
        {addressReview ? <Identifier space={space} claim={group.find(c => c.canWrite && c.reviewToken) ?? claim} writable={!blocked && !!selection} /> : claim.identifier && <a href="/memory/review">Needs checking in Memory</a>}
        <ReadError name="Suggestion" space={space} error={access.error} />
        {error && <p role="alert">{error}</p>}
      </div>
      {(repeated ? !!selection && !!access.data : access.data?.canWrite) ? (
        <div className={address ? 'tools address-decisions' : 'tools'}>
          {acceptFirst ? accept : earlier}
          {acceptFirst ? earlier : accept}
          {address && selection && !saving && claim.addressGroup?.canManage && !claim.replacementUnavailable && (
            <AddressChoice space={space} group={group} stale={blocked} />
          )}
          <wa-button appearance="outlined" size="small" disabled={blocked || saving} onClick={() => submit('reject')}>
            Reject
          </wa-button>
        </div>
      ) : (
        <small>{access.loading ? <Loading as="line">Checking access…</Loading> : 'Read only'}</small>
      )}
    </div>
  );
}

function Details({ row, space }: { row: Proposal; space: Space }) {
  const d = row.delivery;
  const day = localDateOf(new Date(d.createdAt));
  return (
    <div className="grow">
      <SpaceLabel space={space} />{' '}
      <small>
        · {d.flowName} · {shortDate(day)}
      </small>
      <div>
        <DocLink space={space} source={{ fileId: d.fileId, versionId: d.versionId, name: d.fileName ?? undefined }}>
          {d.fileName || d.fileId}
        </DocLink>
      </div>
      {row.actions.map((action, i) => (
        <div key={i} className="muted">
          {action}
        </div>
      ))}
      {row.keptBy && <small>Goes to {row.keptBy}. Can’t be undone there.</small>}
      {row.blocked && (
        <p>
          {row.blocked} <a href={evidence(d.space, d.fileId)}>Open in v1</a>
        </p>
      )}
    </div>
  );
}

export function Decisions(props: Props) {
  const active = useActive();
  return active ? <List key={JSON.stringify(props.visible.map((s) => s.site.slug))} {...props} /> : null;
}

function List({ visible, limit, addressReview, flow, onCount }: Props) {
  const status = useSyncExternalStore(subscribe, outcome);
  const [page, setPage] = useState<Page>();
  const [selected, setSelected] = useState<string[]>([]);
  const [ask, setAsk] = useState<{ rows: Proposal[]; decision: Decision }>();
  const suggestions = useReads(visible, reads.graphSuggestions({ limit: 100 }));
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let stopped = false,
      loading = false;
    async function load() {
      if (document.hidden || loading || !visible.length) return;
      loading = true;
      const next = await proposals(visible.map((s) => s.site.slug)).catch((e) => ({
        rows: [],
        errors: [reason(e)],
        capped: false,
      }));
      loading = false;
      // Leave the reviewed snapshot in place. decide() checks every batch
      // against fresh proposals and never includes arrivals during review.
      if (!stopped) setPage(next);
    }
    void load();
    const interval = setInterval(load, 60000);
    document.addEventListener('visibilitychange', load);
    return () => {
      stopped = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', load);
    };
  }, [refresh, status.revision]);
  const all = page?.rows.filter((r) => outstanding(r) && (!flow || r.delivery.flowId === flow)) ?? [];
  const flowName = flow ? page?.rows.find((r) => r.delivery.flowId === flow)?.delivery.flowName : undefined;
  const rows = all.slice(0, limit);
  const chosen = rows.filter((r) => selected.includes(r.id));
  const batch = chosen.length ? chosen : rows;
  const space = (r: Proposal) => visible.find((s) => s.site.slug === r.delivery.space)!;
  // Suggested facts are not any flow's.
  const claims = (flow ? [] : suggestions)
    .flatMap((r) => reviewGroups(r.data?.claims ?? []).map((group) => ({ group, space: r.space, stale: !!r.error })))
    .slice(0, limit === undefined ? undefined : limit - rows.length);
  const known = !!page && !suggestions.some((s) => s.loading);
  const number = rows.length + claims.length;
  // One flow's are not all of them.
  useEffect(() => {
    if (known && !flow) onCount?.(number);
  }, [known, flow, number, onCount]);
  const busy = status.running;
  const scope = chosen.length ? 'selected' : 'all';
  if (!visible.length) return null;
  return (
    <section className="inbox-decisions" aria-label="Decisions">
      <h2>
        Waiting for you{' '}
        {addressReview && !!claims.length && (
          <small>
            · {claims.length} suggested {claims.length === 1 ? 'fact' : 'facts'}
          </small>
        )}{' '}
        {limit && <a href="/inbox?show=you">See all in Inbox</a>}
      </h2>
      {flow && (
        <p role="status">
          Showing what {flowName ? '“' + flowName + '”' : 'one flow'} waits on. <SectionLink href="/inbox?show=you">Show everything</SectionLink>{' '}
          · <SectionLink href="/flows">Flows</SectionLink>
        </p>
      )}
      {suggestions.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Suggestions" error={r.error} />
      ))}
      {page?.errors.map((error, i) => (
        <p key={i} role="alert">
          {error}{' '}
          <wa-button appearance="outlined" size="small" onClick={() => setRefresh((x) => x + 1)}>
            Refresh
          </wa-button>
        </p>
      ))}
      {page?.capped && (
        <p>Showing up to 200 proposals per flow. Review the next group separately after deciding these.</p>
      )}
      {status.message && <p role="status">{status.message}</p>}
      {status.errors.map((error, i) => (
        <p key={i} role="alert">
          {error}
        </p>
      ))}
      {!limit && !!rows.length && (
        <div className="tools bulk">
          <wa-button
            size="small"
            variant="brand"
            disabled={busy || batch.some((r) => !!r.blocked)}
            onClick={() => setAsk({ rows: batch, decision: 'approve' })}
          >
            Approve {scope} ({batch.length})
          </wa-button>
          <wa-button
            appearance="outlined"
            size="small"
            disabled={busy}
            onClick={() => setAsk({ rows: batch, decision: 'dismiss' })}
          >
            Dismiss {scope} ({batch.length})
          </wa-button>
          {!!chosen.length && (
            <wa-button appearance="outlined" size="small" onClick={() => setSelected([])}>
              Clear selection
            </wa-button>
          )}
        </div>
      )}
      <div
        className="panel"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          const links = Array.from(
            e.currentTarget.querySelectorAll<HTMLAnchorElement>('.row .grow > div > a, .row .grow > a'),
          );
          const i = links.indexOf(e.target as HTMLAnchorElement);
          if (i < 0) return;
          e.preventDefault();
          links[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
        }}
      >
        {rows.map((row) => (
          <div className="row" key={row.id}>
            {!limit && (
              <wa-checkbox
                disabled={busy}
                checked={selected.includes(row.id)}
                onChange={() =>
                  setSelected((ids) => (ids.includes(row.id) ? ids.filter((id) => id !== row.id) : [...ids, row.id]))
                }
              >
                <span className="wa-visually-hidden">Select {row.delivery.fileName}</span>
              </wa-checkbox>
            )}
            <Details row={row} space={space(row)} />
            <div className="tools">
              <wa-button
                size="small"
                variant="brand"
                disabled={busy || !!row.blocked}
                onClick={() => setAsk({ rows: [row], decision: 'approve' })}
              >
                Approve
              </wa-button>
              <wa-button
                appearance="outlined"
                size="small"
                disabled={busy}
                onClick={() => void decide([row], 'dismiss')}
              >
                Dismiss
              </wa-button>
            </div>
          </div>
        ))}
        {claims.map((r) => (
          <Suggestion addressReview={addressReview} key={r.space.site.slug + ':' + r.group[0]!.id} {...r} />
        ))}
        {!page || suggestions.some((s) => s.loading) ? (
          <Loading as={rows.length || claims.length ? 'line' : 'rows'} rows={1}>
            Loading decisions…
          </Loading>
        ) : (
          !rows.length && !claims.length && <Empty>No decisions to show.</Empty>
        )}
      </div>
      {ask && (
        <Confirm
          title={ask.decision === 'approve' ? 'Approve these deliveries?' : 'Dismiss these deliveries?'}
          confirm={(ask.decision === 'approve' ? 'Approve ' : 'Dismiss ') + ask.rows.length}
          onClose={() => setAsk(undefined)}
          onConfirm={() => {
            setAsk(undefined);
            setSelected([]);
            void decide(ask.rows, ask.decision);
          }}
        >
          {ask.rows.map((row) => (
            <div className="row" key={row.id}>
              <Details row={row} space={space(row)} />
            </div>
          ))}
        </Confirm>
      )}
    </section>
  );
}
