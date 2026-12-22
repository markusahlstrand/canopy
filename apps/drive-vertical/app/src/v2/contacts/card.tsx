import { Mail, Phone, MapPin, Globe, Cake, StickyNote } from 'lucide-react';
import type { ReactNode } from 'react';
import { reads, useReads, type Space } from '../data';
import { SectionLink } from '../ui';
import { birthdayText, initials, type Contact } from './model';

const label = (l: string) => l.charAt(0).toUpperCase() + l.slice(1);
const href = (text: string) => (/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : 'https://' + text);
const safe = (text: string) => /^https?:\/\//i.test(href(text));
/** Where a contact is in Memory: the same id, in the same space. */
export const memoryAddress = (space: Space, id: string) =>
  '/v2/memory/entity?' + new URLSearchParams({ space: space.site.slug, id });

function Part({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section className="part" aria-label={title}>
      <span className="part-icon" aria-hidden>
        {icon}
      </span>
      <div className="part-body">{children}</div>
    </section>
  );
}

/** One contact, read: what the card holds, and the way into Memory. */
export function Card({ space, contact, saving }: { space: Space; contact: Contact; saving: boolean }) {
  // How many documents name this contact is only known once the server has the card.
  const kept = !saving && contact.revision > 0;
  const [detail] = useReads(kept ? [space] : [], reads.getContact({ contactId: contact.id }));
  const documents = kept ? detail?.data?.documents : undefined;
  return (
    <article className="contact-card" aria-label={contact.name}>
      <header>
        <span className={'avatar large ' + (contact.kind === 'org' ? 'org' : '')} aria-hidden>
          {initials(contact.name)}
        </span>
        <div>
          <h2>{contact.name}</h2>
          {(contact.title || contact.organization) && (
            <p className="muted">{[contact.title, contact.organization].filter(Boolean).join(' · ')}</p>
          )}
          <small>
            {contact.kind === 'org' ? 'Organisation' : 'Person'} · {space.site.name}
          </small>
        </div>
      </header>
      {!!contact.emails.length && (
        <Part icon={<Mail size={18} />} title="Email">
          {contact.emails.map((e, i) => (
            <p key={i}>
              <a href={'mailto:' + e.address}>{e.address}</a> <small>{label(e.label)}</small>
            </p>
          ))}
        </Part>
      )}
      {!!contact.phones.length && (
        <Part icon={<Phone size={18} />} title="Phone">
          {contact.phones.map((p, i) => (
            <p key={i}>
              <a href={'tel:' + p.number.replace(/[^\d+]/g, '')}>{p.number}</a> <small>{label(p.label)}</small>
            </p>
          ))}
        </Part>
      )}
      {!!contact.addresses.length && (
        <Part icon={<MapPin size={18} />} title="Address">
          {contact.addresses.map((a, i) => (
            <p key={i} className="lines">
              {a.full} <small>{label(a.label)}</small>
            </p>
          ))}
        </Part>
      )}
      {!!contact.urls.length && (
        <Part icon={<Globe size={18} />} title="Web">
          {contact.urls.map((u, i) => (
            <p key={i}>
              {safe(u.uri) ? (
                <a href={href(u.uri)} target="_blank" rel="noreferrer noopener">
                  {u.uri}
                </a>
              ) : (
                u.uri
              )}{' '}
              <small>{label(u.label)}</small>
            </p>
          ))}
        </Part>
      )}
      {contact.birthday && (
        <Part icon={<Cake size={18} />} title="Birthday">
          <p>{birthdayText(contact.birthday)}</p>
        </Part>
      )}
      {contact.notes && (
        <Part icon={<StickyNote size={18} />} title="Notes">
          <p className="lines">{contact.notes}</p>
        </Part>
      )}
      <footer>
        {!saving && (
          <SectionLink href={memoryAddress(space, contact.id)}>
            Open in Memory
            {!!documents && ' · ' + documents + (documents === 1 ? ' document names them' : ' documents name them')}
          </SectionLink>
        )}
      </footer>
    </article>
  );
}
