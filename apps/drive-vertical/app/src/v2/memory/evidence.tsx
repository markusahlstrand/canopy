import { predicateById, type GraphClaim, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { dateAt, formatDay, formatDays, localDateOf, today } from '../../schedule-dates';
import { fileLink } from '../../file-links';
import type { Space } from '../data';
import { navigate } from '../route';

export function EntityLink({ space, entity }: { space: Space; entity: GraphEntity }) {
  const href = '/v2/memory/entity?' + new URLSearchParams({ space: space.site.slug, id: entity.id });
  return (
    <a
      data-entity=""
      href={href}
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(href);
      }}
    >
      {entity.name}
    </a>
  );
}
function label(node: GraphClaim['subject']) {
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
    c.fileName,
    c.validTime,
    c.ingestTime,
    predicateById(c.predicate)?.sensitive ? null : c.quote,
  ].join(' ');
}
function dateLabel(value: string) {
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(value) ? dateAt(value) : new Date(value);
  if (!Number.isFinite(instant.getTime())) return value;
  const day = localDateOf(instant);
  return day.slice(0, 4) === today().slice(0, 4) ? formatDay(day) : formatDays(day, day);
}
const fields: Record<string, string> = {
  address: 'Address',
  worksFor: 'Employer',
  memberOf: 'Member of',
  parentOrganization: 'Parent organization',
  location: 'Location',
};
function fieldLabel(id: string) {
  const text = fields[id] ?? predicateById(id)?.label.replace(/^has /, '') ?? id;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
export function Evidence({ space, claim: c, self }: { space: Space; claim: GraphClaim; self?: string }) {
  const predicate = predicateById(c.predicate);
  const isSelf = (n: GraphClaim['subject']) => n.kind === 'entity' && n.entity.id === self;
  const node = (n: GraphClaim['subject']) =>
    n.kind === 'entity' && !isSelf(n) ? <EntityLink space={space} entity={n.entity} /> : label(n);
  return (
    <div className="evidence">
      <p>
        {isSelf(c.subject) ? (
          fieldLabel(c.predicate) + ':'
        ) : (
          <>
            {node(c.subject)} {predicate?.label ?? c.predicate}
          </>
        )}{' '}
        <strong>{node(c.object)}</strong>
      </p>
      {c.quote && !predicate?.sensitive && <p className="muted">“{c.quote}”</p>}
      <small>
        {space.site.name} · <a href={fileLink(c.fileId, space.site.slug)}>{c.fileName ?? 'Open document'}</a> · Version{' '}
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
      {c.status === 'suggested' && c.confidence !== null && <small>{Math.round(c.confidence * 100)}% confidence</small>}
    </div>
  );
}
