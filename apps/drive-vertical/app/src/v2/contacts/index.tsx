import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { reads, useReads, type SectionProps, type Space } from '../data';
import { navigate, useRoute } from '../route';
import { Confirm, Empty, PageActions, Pending, ReadError, SidePanel, SpaceLabel, WriteStatus } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Notice, useNotices } from '../documents/notices';
import { Card } from './card';
import { ContactFields } from './form';
import {
  contacts,
  createOf,
  drawn,
  formOfDraft,
  emptyForm,
  formOf,
  initials,
  patchOf,
  problems,
  restoreDraft,
  shown,
  subline,
  unchanged,
  type Change,
  type Contact,
  type Draft,
  type Entry,
  type Form,
  type Order,
  type Show,
} from './model';
import './style.css';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const here = (query: Record<string, string>) => '/v2/contacts' + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
const open = (space: Space, id: string) => here({ space: space.site.slug, id });
/** How long Undo stays after a delete. */
const UNDO_MS = 10_000;

/** A change that was refused, for the form it is corrected in: a new contact with the entity it was for, or an edit with what was typed. */
let retried: { draft?: Draft; edit?: Form } | null = null;
type Gone = { key: string; space: Space; contact: Contact };

export default function Contacts({ visible }: SectionProps) {
  const { query } = useRoute();
  const [search, setSearch] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [order, setOrder] = useState<Order>('name');
  /** One space, or `''` for every space shown. */
  const [only, setOnly] = useState('');
  const [gone, setGone] = useState<Gone[]>([]);
  const { corner } = useNotices();
  const results = useReads(visible, reads.listContacts({ limit: 1000 }));
  const slugOf = query.get('space');
  const chosen = visible.find((s) => s.site.slug === slugOf);
  const id = query.get('id');
  const mode = query.has('new') ? 'new' : id && query.has('edit') ? 'edit' : id ? 'card' : 'list';

  const rows = useMemo(
    () =>
      results.flatMap(({ space, data, asOf }) => {
        if (!data) return [];
        const queue = contacts(space);
        return queue.view(data.contacts, asOf, space.viewer ?? '').map((contact): Entry => ({ space, contact, saving: queue.isSaving(contact.id) }));
      }),
    // The queues and reads move on emit, which re-renders this section.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [results, visible.map((s) => s.revision()).join(',')],
  );
  const canWrite = (space: Space) => !!results.find((r) => r.space === space)?.data?.canWrite;
  const writable = visible.filter(canWrite);
  const inScope = only && visible.some((s) => s.site.slug === only) ? rows.filter((r) => r.space.site.slug === only) : rows;
  const list = shown(inScope, search, show, order);
  const listed = rows.find((r) => r.space === chosen && r.contact.id === id);
  // The list is cut at 1000, so a card that is open may not be in it: it is read by its id.
  const [direct] = useReads(id && chosen && !listed && !results.some((r) => r.loading) ? [chosen] : [], reads.getContact({ contactId: id ?? '' }));
  const selected: Entry | undefined = listed ?? (direct?.data && chosen ? { space: chosen, contact: direct.data } : undefined);
  const loading = results.some((r) => r.loading) || !!direct?.loading;
  const total = rows.length;
  // The form starts in a space that takes contacts, so it waits until every space has said once. After that it stays.
  const known = useRef(false);
  if (!loading) known.current = true;

  const close = () => navigate(here({}));
  const send = (space: Space, change: Omit<Change, 'key'>) => void contacts(space).send({ ...change, key: crypto.randomUUID() });
  const remove = (entry: Entry) => {
    const { space, contact } = entry;
    send(space, { id: contact.id, title: 'Delete ' + contact.name, remove: { contactId: contact.id, revision: contact.revision }, was: contact });
    setGone((all) => [...all, { key: contact.id, space, contact }]);
    close();
  };
  const undo = (note: Gone) => {
    setGone((all) => all.filter((n) => n !== note));
    send(note.space, {
      id: crypto.randomUUID(),
      title: 'Restore ' + note.contact.name,
      create: { ...restoreDraft(note.contact), entityId: note.contact.id },
      was: note.contact,
    });
  };

  return (
    <section className="contacts-page" aria-label="Contacts">
      <PageActions>
        <wa-button
          size="small"
          variant="brand"
          disabled={!writable.length}
          title={writable.length ? undefined : 'You can only read the spaces shown'}
          onClick={() => navigate(here({ new: '1', space: (writable.find((s) => s.site.slug === only) ?? (chosen && canWrite(chosen) ? chosen : writable[0]))!.site.slug }))}
        >
          New contact
        </wa-button>
      </PageActions>
      <div className="contacts-tools">
        <wa-input
          className="grow wa-visually-hidden-label"
          type="search"
          label="Search contacts"
          placeholder="Search contacts"
          value={search}
          onInput={(e) => setSearch(value(e))}
        />
        {visible.length > 1 && (
          <wa-select className="wa-visually-hidden-label" label="Show space" value={only} onChange={(e) => setOnly(value(e))}>
            <wa-option value="">All spaces</wa-option>
            {visible.map((s) => (
              <wa-option key={s.site.slug} value={s.site.slug}>
                {s.site.name}
              </wa-option>
            ))}
          </wa-select>
        )}
        <wa-select className="wa-visually-hidden-label" label="Sort contacts" value={order} onChange={(e) => setOrder(value(e) as Order)}>
          <wa-option value="name">Name</wa-option>
          <wa-option value="recent">Recently changed</wa-option>
        </wa-select>
      </div>
      <nav className="tabs" aria-label="Kinds of contact">
        {(
          [
            ['all', 'All'],
            ['individual', 'People'],
            ['org', 'Organisations'],
          ] as const
        ).map(([key, label]) => (
          <button type="button" key={key} aria-pressed={show === key ? 'true' : 'false'} onClick={() => setShow(key)}>
            {label}
          </button>
        ))}
      </nav>
      {visible.map((space) => {
        const queue = contacts(space);
        return queue.pending.size ? (
          <WriteStatus
            key={space.site.slug}
            queue={queue}
            edit={(c) =>
              (c.create || c.update) && (
                <wa-button
                  size="small"
                  onClick={() => {
                    const was = c.update && rows.find((r) => r.space === space && r.contact.id === c.update!.contactId)?.contact;
                    if (c.create) {
                      retried = { draft: c.create };
                      queue.discard(c.id);
                      navigate(here({ new: '1', space: space.site.slug }));
                    } else if (was && c.update) {
                      // What was typed goes into the form before the refused change is put away.
                      const typed = drawn(was, c, space.viewer ?? '');
                      retried = { edit: typed ? formOf(typed) : undefined };
                      queue.discard(c.id);
                      navigate(here({ space: space.site.slug, id: was.id, edit: '1' }));
                    }
                  }}
                >
                  Edit
                </wa-button>
              )
            }
          />
        ) : null;
      })}
      {results.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Contacts" error={r.error} />
      ))}
      {results
        .filter((r) => r.data?.contacts.length === 1000)
        .map((r) => (
          <small key={r.space.site.slug}>Showing the first 1000 contacts in {r.space.site.name}.</small>
        ))}
      {list.length > 0 && (
        <ul className="panel contact-list" aria-label="Contacts">
          {list.map(({ space, contact, saving }) => (
            <li className="row" key={space.site.slug + ':' + contact.id}>
              <span className={'avatar ' + (contact.kind === 'org' ? 'org' : '')} aria-hidden>
                {initials(contact.name)}
              </span>
              <div className="grow">
                {contact.revision ? (
                  <a
                    href={open(space, contact.id)}
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      navigate(open(space, contact.id));
                    }}
                  >
                    {contact.name}
                  </a>
                ) : (
                  contact.name
                )}
                <br />
                <small>{subline(contact)}</small>
              </div>
              {saving && <wa-badge variant="neutral">Saving…</wa-badge>}
              <SpaceLabel space={space} />
            </li>
          ))}
        </ul>
      )}
      <Pending of={results} empty={!list.length} as="rows" rows={5}>
        Loading contacts…
      </Pending>
      {!loading && !list.length && (
        <Empty>
          {!visible.length
            ? 'No spaces shown.'
            : total
              ? 'No contact matches.'
              : writable.length
                ? 'No contacts yet. Add the people and organisations you keep in touch with.'
                : 'No contacts in the spaces shown.'}
        </Empty>
      )}
      {mode === 'card' && (
        <SidePanel title={selected?.contact.name ?? 'Contact'} onClose={close}>
          {selected ? (
            <>
              <Card space={selected.space} contact={selected.contact} saving={!!selected.saving} />
              {canWrite(selected.space) ? (
                <div className="tools">
                  <wa-button
                    variant="brand"
                    disabled={selected.saving}
                    onClick={() => navigate(here({ space: selected.space.site.slug, id: selected.contact.id, edit: '1' }))}
                  >
                    Edit
                  </wa-button>
                  <wa-button variant="danger" appearance="outlined" disabled={selected.saving} onClick={() => remove(selected)}>
                    Delete
                  </wa-button>
                </div>
              ) : (
                <small className="muted">You can read this space, not change it.</small>
              )}
            </>
          ) : loading ? (
            <p role="status">Loading…</p>
          ) : (
            <Empty>This contact is not here any more.</Empty>
          )}
        </SidePanel>
      )}
      {((mode === 'new' && known.current) || (mode === 'edit' && selected && canWrite(selected.space))) && (
        <Editor
          key={mode + ':' + (id ?? '')}
          mode={mode}
          entry={mode === 'edit' ? selected : undefined}
          spaces={writable}
          start={chosen}
          onSave={(space, form, was, entityId) => {
            if (was) {
              const patch = patchOf(form, was);
              if (!unchanged(patch))
                send(space, { id: was.id, title: 'Save ' + was.name, update: { contactId: was.id, revision: was.revision, ...patch } });
              navigate(open(space, was.id));
            } else {
              send(space, { id: crypto.randomUUID(), title: 'Add ' + (createOf(form).name || 'contact'), create: createOf(form, entityId) });
              close();
            }
          }}
          onClose={() => (mode === 'edit' && id && chosen ? navigate(open(chosen, id)) : close())}
        />
      )}
      {mode === 'edit' && !selected && !loading && id && (
        <SidePanel title="Contact" onClose={close}>
          <Empty>This contact is not here any more.</Empty>
        </SidePanel>
      )}
      {corner &&
        createPortal(
          gone.map((note) => (
            <Undo key={note.key} note={note} onUndo={() => undo(note)} onEnd={() => setGone((all) => all.filter((n) => n !== note))} />
          )),
          corner,
        )}
    </section>
  );
}

/** What was deleted, with Undo, once the server has done it. */
function Undo({ note, onUndo, onEnd }: { note: Gone; onUndo: () => void; onEnd: () => void }) {
  const queue = contacts(note.space);
  const waiting = queue.pending.has(note.contact.id);
  const done = queue.undoable.has(note.contact.id);
  // While the delete is on its way, or refused and waiting for Retry, there is nothing to undo yet.
  // A refused one that is put away leaves nothing at all.
  useEffect(() => {
    if (!waiting && !done) onEnd();
  });
  if (waiting || !done) return null;
  return (
    <Notice id={'deleted ' + note.key} holds text={note.contact.name + ' deleted'} lasts={UNDO_MS} onEnd={onEnd}>
      <wa-button size="small" variant="brand" onClick={onUndo}>
        Undo<span className="wa-visually-hidden"> deleting {note.contact.name}</span>
      </wa-button>
    </Notice>
  );
}

function Editor({
  mode,
  entry,
  spaces,
  start,
  onSave,
  onClose,
}: {
  mode: 'new' | 'edit';
  entry?: Entry;
  spaces: Space[];
  start?: Space;
  onSave: (space: Space, form: Form, was?: Contact, entityId?: string) => void;
  onClose: () => void;
}) {
  // The card as it was when the form opened: what is sent is measured against it, and its revision is the one sent.
  const [snap] = useState(entry?.contact);
  const [from] = useState(() => {
    const was = retried;
    retried = null;
    return was;
  });
  const base = useMemo<Form>(() => (snap ? formOf(snap) : emptyForm()), [snap]);
  const initial = useMemo<Form>(() => from?.edit ?? (from?.draft ? formOfDraft(from.draft) : base), [from, base]);
  const [form, set] = useState<Form>(initial);
  const [space, setSpace] = useState<Space | undefined>(entry?.space ?? (start && spaces.includes(start) ? start : spaces[0]));
  const [asked, ask] = useState(false);
  const [tried, tryOnce] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(base);
  useLeaveWarning(dirty);
  const wrong = problems(form);
  const saved = entry ? entry.space.site.name : space?.site.name;
  return (
    <>
      <SidePanel title={mode === 'edit' ? 'Edit contact' : 'New contact'} onClose={() => (dirty ? ask(true) : onClose())}>
        <form
          className="contact-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            tryOnce(true);
            if (!wrong.length && space) onSave(space, form, snap, from?.draft?.entityId);
          }}
        >
          {mode === 'new' && spaces.length > 1 ? (
            <wa-select label="Save to space" value={space?.site.slug ?? ''} onChange={(e) => setSpace(spaces.find((s) => s.site.slug === value(e)))}>
              {spaces.map((s) => (
                <wa-option key={s.site.slug} value={s.site.slug}>
                  {s.site.name}
                </wa-option>
              ))}
            </wa-select>
          ) : (
            <small>{saved}</small>
          )}
          <ContactFields form={form} set={set} kindFixed={mode === 'edit'} />
          {tried && wrong.length > 0 && (
            <ul role="alert" className="problem">
              {wrong.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <div className="tools">
            <wa-button type="button" onClick={() => (dirty ? ask(true) : onClose())}>
              Cancel
            </wa-button>
            <wa-button type="submit" variant="brand" disabled={!space || (mode === 'edit' && !dirty)}>
              {mode === 'edit' ? 'Save' : 'Add contact'}
            </wa-button>
          </div>
        </form>
      </SidePanel>
      {asked && (
        <Confirm title="Discard changes?" confirm="Discard" onClose={() => ask(false)} onConfirm={onClose}>
          <p>What you typed here is not saved yet.</p>
        </Confirm>
      )}
    </>
  );
}
