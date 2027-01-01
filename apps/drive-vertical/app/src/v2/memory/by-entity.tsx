import { useId, useState } from 'react';
import {
  predicateById,
  reviewGroups,
  reviewSelection,
  type GraphClaim,
  type GraphEntity,
} from '@canopy/scope-drive/spec/model';
import { ApiError } from '../api.generated';
import { reads, useReads, type Space } from '../data';
import { claimSource, DocLink } from '../document-panel/context';
import { Empty, Loading, ReadError } from '../ui';
import { dateLabel, EntityLink, fieldLabel, label, matches, searchable } from './evidence';

const PAGE = 10;
const KIND: Record<GraphEntity['type'], string> = { Person: 'Person', Organization: 'Company', Place: 'Place' };

/** A value that identifies or pays someone: a person decides it with the documents in front of them, never by default. */
const careful = (predicate: string) => {
  const p = predicateById(predicate);
  return !!p && (!!p.sensitive || !!p.matchKey || ('value' in p.range && p.range.value === 'iban'));
};
const pays = (predicate: string) => {
  const p = predicateById(predicate);
  return !!p && 'value' in p.range && p.range.value === 'iban';
};

type Row = { key: string; claims: GraphClaim[]; first: GraphClaim; documents: number; choice: boolean; why: string | null };

/** One row per value, with why it is not ticked from the start (null: ticked). */
function rowsOf(claims: GraphClaim[]): Row[] {
  const groups = reviewGroups(claims);
  const values = new Map<string, number>();
  for (const g of groups) values.set(g[0]!.predicate, (values.get(g[0]!.predicate) ?? 0) + 1);
  return groups
    .map((g) => {
      const first = g[0]!;
      const choice = predicateById(first.predicate)?.cardinality === 'single' && values.get(first.predicate)! > 1;
      const why = !reviewSelection(g) ? 'Read only for you'
        : first.identifier ? 'Who it belongs to needs checking in the list'
        : first.replacementUnavailable ? 'It would replace a value you cannot see'
        : choice && first.replaces.length ? 'Choose one. Replaces ' + first.replaces.join(', ')
        : choice ? 'Choose one'
        : first.replaces.length ? 'Replaces ' + first.replaces.join(', ')
        : careful(first.predicate) ? 'Check before accepting'
        : null;
      return { key: g.map((c) => c.id).join(','), claims: g, first, documents: new Set(g.map((c) => c.fileId)).size, choice, why };
    })
    .sort((a, b) => a.first.predicate.localeCompare(b.first.predicate) || b.documents - a.documents);
}

/**
 * A decision takes at most 100 claims. An accept sends the first 100, and the server accepts the
 * further copies of the value itself (a second call would carry stale tokens); a reject sends all.
 */
const MAX_CLAIMS = 100;
function batches(selection: NonNullable<ReturnType<typeof reviewSelection>>, decision: 'accept' | 'reject') {
  const out: (typeof selection)[] = [];
  for (let i = 0; i < selection.claimIds.length; i += MAX_CLAIMS) {
    const part = (list: string[]) => list.slice(i, i + MAX_CLAIMS);
    out.push({ fileId: selection.sourceFiles[i]!, claimIds: part(selection.claimIds), sourceFiles: part(selection.sourceFiles), expected: part(selection.expected) });
    if (decision === 'accept') break;
  }
  return out;
}

type Receipt = { fileId: string; undoId: string };
type Outcome = { who: string; done: number; failed: { what: string; reason: string }[]; receipts: Receipt[]; verb: string };
type Shared = { busy: boolean; setBusy: (b: boolean) => void; report: (o: Outcome | null) => void };

function Card({ space, claims, documents, shared }: { space: Space; claims: GraphClaim[]; documents: number; shared: Shared }) {
  const rows = rowsOf(claims);
  // One radio group per field on this card only.
  const card = useId();
  const entity = claims[0]!.subject.kind === 'entity' ? claims[0]!.subject.entity : null;
  const blocked = (r: Row) => !reviewSelection(r.claims) || !!r.first.identifier || !!r.first.replacementUnavailable;
  // A tick holds for the row as it was when ticked: if a refresh changes why it needs care (a value became
  // current meanwhile, a second one arrived), the tick goes and the person decides again.
  const tick = (r: Row) => r.key + '|' + (r.why ?? '');
  const [ticked, setTicked] = useState(() => new Set(rows.filter((r) => !r.why).map(tick)));
  const { busy, setBusy, report } = shared;
  const toggle = (r: Row, on: boolean) =>
    setTicked((now) => {
      const next = new Set(now);
      // Several values for a one-value field: picking one leaves the others waiting.
      if (on && r.choice) for (const o of rows) if (o.first.predicate === r.first.predicate) next.delete(tick(o));
      if (on) next.add(tick(r));
      else next.delete(tick(r));
      return next;
    });
  const what = (r: Row) => fieldLabel(r.first.predicate) + ' ' + label(r.first.object);

  /** Each value is its own decision; what fails says why and the rest goes through. */
  async function decide(decision: 'accept' | 'reject', chosen: Row[]) {
    if (busy || !chosen.length) return;
    setBusy(true);
    const result: Outcome = { who: entity?.name ?? '', done: 0, failed: [], receipts: [], verb: decision === 'accept' ? 'Accepted' : 'Rejected' };
    for (const r of chosen) {
      const selection = reviewSelection(r.claims);
      if (!selection) continue;
      try {
        for (const part of batches(selection, decision)) {
          const answer = await space.client(crypto.randomUUID()).decideGraphClaims({
            ...part, decision, ...(decision === 'accept' && r.first.replaces.length ? { replaceCurrent: true } : {}),
          });
          if (answer.undoId) result.receipts.push({ fileId: part.fileId, undoId: answer.undoId });
        }
        result.done++;
      } catch (e) {
        result.failed.push({ what: what(r), reason: e instanceof ApiError || e instanceof Error ? e.message : 'Not saved' });
      }
    }
    if (result.done) space.saved();
    report(result);
    setBusy(false);
    space.refresh();
  }

  const chosen = rows.filter((r) => ticked.has(tick(r)) && !blocked(r));
  return (
    <article className="entity-review panel" aria-label={entity?.name}>
      <header>
        <strong>{entity ? <EntityLink space={space} entity={entity} /> : label(claims[0]!.subject)}</strong>
        <small className="muted">
          {entity ? KIND[entity.type] : ''} · {documents} {documents === 1 ? 'document' : 'documents'}
        </small>
      </header>
      <ul className="entity-review-rows">
        {rows.map((r) => (
          <li key={r.key} className={r.choice ? 'choice' : ''}>
            <label>
              <input
                type={r.choice ? 'radio' : 'checkbox'}
                name={r.choice ? card + r.first.predicate : undefined}
                checked={ticked.has(tick(r))}
                disabled={busy || blocked(r)}
                onChange={(e) => toggle(r, e.currentTarget.checked)}
              />
              <span>
                <small className="muted">{fieldLabel(r.first.predicate)}</small>{' '}
                <strong>{r.first.addressGroup?.preferred ?? label(r.first.object)}</strong>
              </span>
            </label>
            {r.why && !(pays(r.first.predicate) && r.why === 'Check before accepting') && <small className={r.first.replaces.length || r.choice ? 'warn' : 'muted'}>{r.why}</small>}
            {pays(r.first.predicate) && (
              <small className="warn">A wrong bank account sends money to someone else. Compare it with a document you trust.</small>
            )}
            <details>
              <summary>
                {r.documents} {r.documents === 1 ? 'document' : 'documents'}
              </summary>
              {r.claims.map((c) => (
                <div key={c.id} className="proof">
                  {c.quote && !predicateById(c.predicate)?.sensitive && <q>{c.quote}</q>}
                  <DocLink space={space} source={claimSource(c)} sources={r.claims.map(claimSource)}>
                    {c.fileName ?? 'Open document'}
                  </DocLink>
                  <small> · {c.validTime ? dateLabel(c.validTime) : 'Date unknown'}</small>
                </div>
              ))}
            </details>
            <wa-button size="small" appearance="plain" disabled={busy || !reviewSelection(r.claims)} onClick={() => void decide('reject', [r])}>
              Reject
            </wa-button>
          </li>
        ))}
      </ul>
      <div className="actions">
        <wa-button variant="brand" size="small" disabled={busy || !chosen.length} onClick={() => void decide('accept', chosen)}>
          {chosen.length ? `Accept ${chosen.length} ticked` : 'Tick what to accept'}
        </wa-button>
        {rows.length > chosen.length && <small className="muted">The rest stays waiting.</small>}
      </div>
    </article>
  );
}

/** The last step in a space, kept above the cards so its Undo stays when the accepted values leave the queue. */
function Outcome({ outcome, busy, undo }: { outcome: Outcome; busy: boolean; undo: () => void }) {
  return (
    <div role="status" className="entity-review-outcome">
      {outcome.who && <strong>{outcome.who}: </strong>}
      {outcome.done > 0 && `${outcome.verb} ${outcome.done}. `}
      {outcome.failed.map((f, i) => (
        <span key={i} role="alert">
          {f.what}: {f.reason.replace(/\.$/, '')}.{' '}
        </span>
      ))}
      {outcome.receipts.length > 0 && (
        <wa-button size="small" appearance="outlined" disabled={busy} onClick={undo}>
          Undo
        </wa-button>
      )}
    </div>
  );
}

function SpaceCards({ space, query }: { space: Space; query: string }) {
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [outcome, report] = useState<Outcome | null>(null);
  /** One undo for the whole step: every receipt it answered, newest first. */
  async function undo(o: Outcome) {
    setBusy(true);
    const failed: Outcome['failed'] = [];
    // What could not be undone stays, in its order, so Undo can be tried again for it.
    const left: Receipt[] = [];
    for (const r of [...o.receipts].reverse()) {
      try {
        await space.client(crypto.randomUUID()).correctGraphFact({ fileId: r.fileId, edit: { action: 'undo', groupId: r.undoId } });
      } catch (e) {
        failed.push({ what: 'Undo', reason: e instanceof Error ? e.message : 'Not undone' });
        left.unshift(r);
      }
    }
    report(failed.length ? { who: o.who, done: 0, failed, receipts: left, verb: 'Undone' } : null);
    setBusy(false);
    space.saved();
    space.refresh();
  }
  const [result] = useReads([space], reads.entityReview({ offset, limit: PAGE }));
  const data = result?.data;
  if (data && offset > 0 && offset >= data.total) setOffset(Math.max(0, data.total - PAGE));
  const shown = data?.entities.filter((e) => e.claims.length && e.claims.some((c) => matches(searchable(c), query))) ?? [];
  return (
    <section aria-label={space.site.name}>
      <ReadError name="Review" space={space} error={result?.error} />
      {outcome && <Outcome outcome={outcome} busy={busy} undo={() => void undo(outcome)} />}
      {!data && !result?.error && <Loading as="rows" rows={3} />}
      {data && !shown.length && (
        <Empty>{query && data.total > PAGE ? `Nothing on this page of ${space.site.name} matches.` : `No waiting facts in ${space.site.name}${query ? ' match' : ''}.`}</Empty>
      )}
      {data && query && data.total > PAGE && (
        <small className="muted">The search covers the {data.entities.length} shown here of {data.total}. Page on for the rest.</small>
      )}
      {shown.map((e) => (
        <Card key={e.id} space={space} claims={e.claims} documents={e.documents} shared={{ busy, setBusy, report }} />
      ))}
      {data && data.total > PAGE && (
        <nav className="actions" aria-label={'Pages in ' + space.site.name}>
          <wa-button size="small" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</wa-button>
          <small>
            {offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total} in {space.site.name}
          </small>
          <wa-button size="small" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Next</wa-button>
        </nav>
      )}
    </section>
  );
}

/**
 * Waiting facts per person, company or place: tick what to accept, reject one value, undo the whole
 * step. Values that identify or pay someone, replace a current value or compete for one field never
 * start ticked.
 */
export function ByEntity({ spaces, query }: { spaces: Space[]; query: string }) {
  return (
    <div className="by-entity">
      <p className="muted">Most documents first. Ticked values are the safe ones; the rest waits until you tick it.</p>
      {spaces.map((s) => <SpaceCards key={s.site.slug} space={s} query={query} />)}
    </div>
  );
}
