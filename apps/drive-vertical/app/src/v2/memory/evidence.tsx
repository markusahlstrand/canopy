import { predicateById, type GraphClaim, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { dateAt, localDateOf, shortDate } from '../../schedule-dates';
import { claimSource, DocLink } from '../document-panel/context';
import type { Space } from '../data';
import { navigate } from '../route';

export function displayName(entity: GraphEntity) {
  const name = entity.name;
  if (name !== name.toUpperCase() && name !== name.toLowerCase()) return name;
  return name.replace(/\p{L}+/gu, (word) =>
    entity.type === 'Organization' && word.length <= 3 && word === word.toUpperCase()
      ? word
      : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
  );
}
export function EntityLink({ space, entity }: { space: Space; entity: GraphEntity }) {
  const href = '/memory/entity?' + new URLSearchParams({ space: space.site.slug, id: entity.id });
  return (
    <a
      data-entity=""
      title={entity.name}
      href={href}
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(href);
      }}
    >
      {displayName(entity)}
    </a>
  );
}
export function label(node: GraphClaim['subject']) {
  return node.kind === 'entity' ? node.entity.name : node.kind === 'document' ? node.name : node.display;
}
export function matches(text: string, query: string) {
  return text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}
export function searchable(c: GraphClaim) {
  return [
    label(c.subject),
    predicateById(c.predicate)?.label,
    c.predicate,
    label(c.object),
    c.employer?.name,
    c.addressGroup?.preferred,
    c.fileName,
    c.validTime,
    c.ingestTime,
    predicateById(c.predicate)?.sensitive ? null : c.quote,
  ].join(' ');
}
export function dateLabel(value: string) {
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(value) ? dateAt(value) : new Date(value);
  if (!Number.isFinite(instant.getTime())) return value;
  return shortDate(localDateOf(instant));
}
const fields: Record<string, string> = {
  address: 'Address',
  dateIssued: 'Date',
  paymentDueDate: 'Due date',
  worksFor: 'Employer',
  memberOf: 'Member of',
  parentOrganization: 'Parent organization',
  location: 'Location',
};
export function fieldLabel(id: string) {
  const text = fields[id] ?? predicateById(id)?.label.replace(/^has /, '') ?? id;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
export function Evidence({
  space,
  claim: c,
  sourceOnly = false,
  among,
}: {
  space: Space;
  claim: GraphClaim;
  sourceOnly?: boolean;
  /** The other facts' documents of the same suggestion, to step between beside the page. */
  among?: GraphClaim[];
}) {
  const predicate = predicateById(c.predicate);
  const node = (n: GraphClaim['subject']) =>
    n.kind === 'entity' ? <EntityLink space={space} entity={n.entity} /> : label(n);
  return (
    <div className="evidence">
      {!sourceOnly && (
        <p>
          {node(c.subject)} {predicate?.label ?? c.predicate} <strong>{node(c.object)}</strong>
        </p>
      )}
      {c.quote && !predicate?.sensitive && <p className="muted">“{c.quote}”</p>}
      <small>
        {c.canWrite === false && 'Read only · '}
        {space.site.name} · <DocLink space={space} source={claimSource(c)} sources={among?.map(claimSource)}>
          {c.fileName ?? 'Open document'}
        </DocLink> · Version{' '}
        {c.versionId}
      </small>
      <small>
        Applied {c.validTime ? dateLabel(c.validTime) : 'date unknown'} · Recorded {dateLabel(c.ingestTime)}
      </small>
      {c.decidedAt && (
        <small>
          {c.status === 'rejected' ? 'Rejected' : 'Accepted'} {dateLabel(c.decidedAt)}
        </small>
      )}
      {c.status === 'suggested' && c.confidence !== null && (
        <small>{Math.round(c.confidence * 100)}% extraction confidence</small>
      )}
    </div>
  );
}

/** How a fact accepted because documents agree is marked: never as a person's confirmation. */
export function agreedLabel(agreement: NonNullable<GraphClaim['agreement']>) {
  const n = agreement.documents;
  const from = `Accepted automatically from ${n} ${n === 1 ? 'document' : 'documents'}`;
  if (agreement.dated) return from;
  // Fewer than three different dates: it may be old. Say what is known, never more.
  return `${from} · ${agreement.newestDate ? `Date uncertain, newest dated ${dateLabel(agreement.newestDate)}` : 'Date unknown'}`;
}
