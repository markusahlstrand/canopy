import { initialsOf } from '@substrat-run/elements/session';
import type { GraphEntity } from '@canopy/scope-drive/spec/model';
import { reads, useReads, type Space } from '../data';
import { SectionLink, WriteStatus } from '../ui';
import { contacts, splitName } from '../contacts/model';
import '../contacts/style.css';

/**
 * A person or company in Memory is a contact when the space keeps a card for them: the card has the
 * entity's own id. This is the way across, in both directions.
 */
export function ContactLink({ space, entity }: { space: Space; entity: GraphEntity }) {
  const kind = entity.type === 'Person' ? 'individual' : entity.type === 'Organization' ? 'org' : null;
  const [read] = useReads(kind ? [space] : [], reads.listContacts({ limit: 1000 }));
  if (!kind || !read) return null;
  const queue = contacts(space);
  const card = queue.view(read.data?.contacts ?? [], read.asOf, space.viewer ?? '').find((c) => c.id === entity.id);
  const making = [...queue.pending.values()].some((c) => !c.error && c.create?.entityId === entity.id);
  const failed = [...queue.pending.values()].some((c) => c.create?.entityId === entity.id);
  if (!read.data && !failed) return null;
  const make = () => {
    const { given, surname } = splitName(entity.name);
    void queue.send({
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      title: 'Make ' + entity.name + ' a contact',
      create: { kind, name: entity.name, ...(kind === 'individual' && { givenName: given, surname }), entityId: entity.id },
    });
  };
  return (
    <div className="contact-link" role="group" aria-label="Contact">
      {card ? (
        <>
          <span className={'avatar ' + (kind === 'org' ? 'org' : '')} aria-hidden>
            {initialsOf(card.name)}
          </span>
          <SectionLink href={'/v2/contacts?' + new URLSearchParams({ space: space.site.slug, id: card.id })}>
            Open contact card
          </SectionLink>
        </>
      ) : read.data?.canWrite ? (
        <wa-button size="small" disabled={making} onClick={make}>
          Make a contact
        </wa-button>
      ) : null}
      <WriteStatus queue={queue} />
    </div>
  );
}
