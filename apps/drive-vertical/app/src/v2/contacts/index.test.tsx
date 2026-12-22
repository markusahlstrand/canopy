import { slotRef } from '../slots';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { Space } from '../data';
import { ApiError } from '../api.generated';
import { RouteContext, navigate, useLocation } from '../route';
import { Notices } from '../documents/notices';
import Contacts from './index';
import { ContactLink } from '../memory/contact';
import type { Contact } from './model';

const card = (over: Partial<Contact> = {}): Contact => ({
  id: 'c1', kind: 'individual', name: 'Ada Green', givenName: 'Ada', surname: 'Green', organization: 'Maple Studio', title: 'Designer',
  emails: [{ address: 'ada@maple.example', label: 'work' }], phones: [{ number: '+34 600 111 222', label: 'mobile' }],
  addresses: [{ full: 'Carrer Gran 1', label: 'home' }], urls: [{ uri: 'maple.example', label: 'work' }], birthday: '1990-04-23', notes: 'Met at the fair.', card: {},
  createdAt: '2026-12-01T10:00:00Z', createdBy: 'p1', updatedAt: '2026-12-01T10:00:00Z', updatedBy: 'p1', revision: 1, ...over,
});
const org = card({ id: 'o1', kind: 'org', name: 'Maple Studio', givenName: '', surname: '', organization: '', title: '', emails: [], phones: [], addresses: [], urls: [], birthday: null, notes: '', updatedAt: '2026-12-02T10:00:00Z' });

/** Cards the list does not hold (it is cut at 1000) but a read by id does. */
let hidden: Contact[];
let store: Record<string, { contacts: Contact[]; canWrite: boolean }>;
let api: Record<'createContact' | 'updateContact' | 'deleteContact' | 'getContact', ReturnType<typeof vi.fn>>;

const make = (slug: string) => new Space({ slug, name: slug === 'home' ? 'Home' : 'Studio' } as never);
function Harness({ spaces }: { spaces: Space[] }) {
  useSyncExternalStore(
    (notify) => {
      const off = spaces.map((s) => s.subscribe(notify));
      return () => off.forEach((f) => f());
    },
    () => spaces.map((s) => s.revision()).join(),
  );
  const route = useLocation();
  return (
    <RouteContext.Provider value={route}>
      <Notices>
        <Contacts visible={spaces} day="2026-12-22" />
      </Notices>
    </RouteContext.Provider>
  );
}
const mount = (...slugs: string[]) => {
  const spaces = slugs.map(make);
  spaces.forEach((s) => vi.spyOn(s, 'client').mockReturnValue(api as never));
  return { spaces, ...render(<Harness spaces={spaces} />) };
};
/** A wa-input has no value in jsdom until it is given one; type the way the element reports it. */
const type = (label: string, value: string) => {
  const field = document.querySelector(`[label="${label}"]`) as HTMLInputElement;
  field.value = value;
  fireEvent.input(field);
};
const names = () => screen.getAllByRole('listitem').map((li) => li.querySelector('a')?.textContent);

beforeEach(() => {
  // The frame's place for a section's main action.
  document.body.innerHTML = '<div></div>';
  slotRef('page-actions')(document.body.firstElementChild as HTMLElement);
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  history.replaceState(null, '', '/v2/contacts');
  hidden = [];
  store = { home: { contacts: [card(), org], canWrite: true }, studio: { contacts: [card({ id: 'z1', name: 'Zoe Stone', givenName: 'Zoe', surname: 'Stone', organization: '', title: '' })], canWrite: false } };
  api = {
    createContact: vi.fn(async (input) => card({ id: 'new', name: input.name, revision: 1 })),
    updateContact: vi.fn(async (input) => card({ ...input, revision: input.revision + 1 })),
    deleteContact: vi.fn(async () => ({ ok: true })),
    getContact: vi.fn(async () => ({ ...card(), documents: 3 })),
  };
  vi.spyOn(Space.prototype, 'watch').mockImplementation(function (this: Space, query, land) {
    const data = store[this.site.slug]!;
    void Promise.resolve().then(() => {
      if (query.operation === 'drive/list-contacts') land({ space: this, data: data as never, asOf: this.saveVersion, loading: false });
      else if (query.operation === 'drive/get-contact') {
        const wanted = (query.input as { contactId: string }).contactId;
        const found = [...data.contacts, ...hidden].find((c) => c.id === wanted);
        if (found) land({ space: this, data: { ...found, documents: 3 } as never, asOf: 0, loading: false });
        else land({ space: this, denied: true, error: 'Access refused', loading: false });
      }
      this.emit();
    });
    return () => {};
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('lists the contacts of every space shown, by name, with the space beside each', async () => {
  mount('home', 'studio');
  await screen.findByText('Zoe Stone');
  expect(names()).toEqual(['Ada Green', 'Maple Studio', 'Zoe Stone']);
  const row = screen.getByText('Ada Green').closest('li')!;
  expect(row.textContent).toContain('Designer · Maple Studio');
  expect(row.textContent).toContain('Home');
});

it('searches, narrows to organisations, and orders by what changed last', async () => {
  mount('home', 'studio');
  await screen.findByText('Zoe Stone');
  type('Search contacts', 'zoe');
  expect(names()).toEqual(['Zoe Stone']);
  type('Search contacts', 'nobody');
  expect(screen.getByText('No contact matches.')).toBeTruthy();
  type('Search contacts', '');
  fireEvent.click(screen.getByRole('button', { name: 'Organisations' }));
  expect(names()).toEqual(['Maple Studio']);
  fireEvent.click(screen.getByRole('button', { name: 'All' }));
  const sort = document.querySelector('[label="Sort contacts"]') as HTMLInputElement;
  sort.value = 'recent';
  fireEvent.change(sort);
  expect(names()[0]).toBe('Maple Studio');
});

it('shows one space at a time, and adds to the one shown', async () => {
  store.studio!.canWrite = true;
  mount('home', 'studio');
  await screen.findByText('Zoe Stone');
  const pick = document.querySelector('[label="Show space"]') as HTMLInputElement;
  pick.value = 'studio';
  fireEvent.change(pick);
  expect(names()).toEqual(['Zoe Stone']);
  fireEvent.click(screen.getByText('New contact'));
  await screen.findByRole('dialog', { name: 'New contact' });
  expect(location.search).toBe('?new=1&space=studio');
});

it('opens a card with everything on it, and a way into Memory', async () => {
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  const dialog = await screen.findByRole('article', { name: 'Ada Green' });
  expect(location.search).toBe('?space=home&id=c1');
  expect(within(dialog).getByText('ada@maple.example').getAttribute('href')).toBe('mailto:ada@maple.example');
  expect(within(dialog).getByText('+34 600 111 222').getAttribute('href')).toBe('tel:+34600111222');
  expect(within(dialog).getByText('Carrer Gran 1')).toBeTruthy();
  expect(within(dialog).getByText('maple.example').getAttribute('href')).toBe('https://maple.example');
  expect(within(dialog).getByText('April 23, 1990')).toBeTruthy();
  expect(within(dialog).getByText('Met at the fair.')).toBeTruthy();
  const memory = within(dialog).getByText(/Open in Memory/);
  expect(memory.getAttribute('href')).toBe('/v2/memory/entity?space=home&id=c1');
  await waitFor(() => expect(memory.textContent).toContain('3 documents name them'));
});

it('does not link a javascript: address', async () => {
  store.home!.contacts = [card({ urls: [{ uri: 'javascript:alert(1)', label: 'other' }] })];
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  const dialog = await screen.findByRole('article', { name: 'Ada Green' });
  expect(within(dialog).getByText('javascript:alert(1)').closest('a')).toBeNull();
});

it('is read only in a space the person may not change: no buttons to add, edit or delete', async () => {
  mount('studio');
  expect((await screen.findByText('New contact')).closest('wa-button')!.hasAttribute('disabled')).toBe(true);
  fireEvent.click(await screen.findByText('Zoe Stone'));
  await screen.findByRole('article', { name: 'Zoe Stone' });
  expect(screen.queryByText('Edit')).toBeNull();
  expect(screen.queryByText('Delete')).toBeNull();
  expect(screen.getByText('You can read this space, not change it.')).toBeTruthy();
});

it('adds a contact at once, and says when it is saved', async () => {
  const { spaces } = mount('home', 'studio');
  await screen.findByText('Zoe Stone');
  fireEvent.click(screen.getByText('New contact'));
  await screen.findByRole('dialog', { name: 'New contact' });
  expect(location.search).toBe('?new=1&space=home');
  type('First name', 'Cy');
  type('Last name', 'Cole');
  fireEvent.click(screen.getByText('Add email'));
  type('Email 1', 'cy@example.com');
  // The form is a form: submit it as the button would.
  fireEvent.submit(document.querySelector('form.contact-form')!);
  expect(await screen.findByText('Cy Cole')).toBeTruthy();
  await waitFor(() => expect(api.createContact).toHaveBeenCalledTimes(1));
  expect(api.createContact.mock.calls[0]![0]).toEqual({ kind: 'individual', name: 'Cy Cole', givenName: 'Cy', surname: 'Cole', emails: [{ address: 'cy@example.com', label: 'home' }] });
  expect(spaces[0]!.saveVersion).toBe(1);
});

it('says what is wrong before anything is sent', async () => {
  mount('home');
  await screen.findByText('Ada Green');
  fireEvent.click(screen.getByText('New contact'));
  await screen.findByRole('dialog', { name: 'New contact' });
  fireEvent.submit(document.querySelector('form.contact-form')!);
  expect((await screen.findByRole('alert')).textContent).toContain('A person needs a first or last name.');
  expect(api.createContact).not.toHaveBeenCalled();
});

it('edits only what changed, with the revision it read', async () => {
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  fireEvent.click(await screen.findByText('Edit'));
  await screen.findByRole('dialog', { name: 'Edit contact' });
  type('Last name', 'Greene');
  fireEvent.submit(document.querySelector('form.contact-form')!);
  await waitFor(() => expect(api.updateContact).toHaveBeenCalledTimes(1));
  expect(api.updateContact.mock.calls[0]![0]).toEqual({ contactId: 'c1', revision: 1, givenName: 'Ada', surname: 'Greene', name: 'Ada Greene' });
});

it('asks before throwing away what was typed', async () => {
  mount('home');
  await screen.findByText('Ada Green');
  fireEvent.click(screen.getByText('New contact'));
  await screen.findByRole('dialog', { name: 'New contact' });
  type('First name', 'Cy');
  fireEvent.click(screen.getByText('Cancel'));
  expect(await screen.findByRole('dialog', { name: 'Discard changes?' })).toBeTruthy();
  fireEvent.click(screen.getByText('Discard'));
  await waitFor(() => expect(location.search).toBe(''));
});

it('deletes at once, offers Undo once the server has done it, and puts the card back', async () => {
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  fireEvent.click(await screen.findByText('Delete'));
  await waitFor(() => expect(api.deleteContact).toHaveBeenCalledWith({ contactId: 'c1' }));
  expect(screen.queryByText('Ada Green')).toBeNull();
  const undo = await screen.findByText(/Undo/);
  expect(screen.getByText('Ada Green deleted')).toBeTruthy();
  fireEvent.click(undo);
  await waitFor(() => expect(api.createContact).toHaveBeenCalledTimes(1));
  expect(api.createContact.mock.calls[0]![0]).toMatchObject({ kind: 'individual', name: 'Ada Green', entityId: 'c1', emails: [{ address: 'ada@maple.example', label: 'work' }] });
  expect(await screen.findByText('Ada Green')).toBeTruthy();
});

it('shows a delete the server refused, with a way to try again, and no Undo', async () => {
  api.deleteContact.mockRejectedValue(new ApiError(403, 'Not allowed', null));
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  fireEvent.click(await screen.findByText('Delete'));
  const alert = (await screen.findByRole('alert')).textContent;
  expect(alert).toContain('Delete Ada Green');
  expect(alert).toContain('Not allowed');
  expect(screen.queryByText('Retry')).toBeNull();
  expect(screen.queryByText(/Undo/)).toBeNull();
  expect(await screen.findByText('Ada Green')).toBeTruthy();
});

it('keeps Undo for a delete that is retried and then succeeds', async () => {
  api.deleteContact.mockRejectedValueOnce(new ApiError(503, 'Busy', null));
  mount('home');
  fireEvent.click(await screen.findByText('Ada Green'));
  fireEvent.click(await screen.findByText('Delete'));
  fireEvent.click(await screen.findByText('Retry'));
  expect(await screen.findByText(/Undo/)).toBeTruthy();
});

it('opens a card by its id when the list does not hold it, and does not edit one in a read-only space', async () => {
  history.replaceState(null, '', '/v2/contacts?space=studio&id=z1&edit=1');
  store.studio!.contacts = [];
  hidden = [card({ id: 'z1', name: 'Zoe Stone' })];
  mount('studio');
  await act(async () => {});
  expect(screen.queryByRole('dialog', { name: 'Edit contact' })).toBeNull();
  history.replaceState(null, '', '/v2/contacts?space=studio&id=z1');
  cleanup();
  mount('studio');
  expect(await screen.findByRole('article', { name: 'Zoe Stone' })).toBeTruthy();
});

it('says so when the contact is no longer there', async () => {
  history.replaceState(null, '', '/v2/contacts?space=home&id=gone');
  mount('home');
  expect(await screen.findByText('This contact is not here any more.')).toBeTruthy();
});

it('says there are no contacts yet', async () => {
  store.home!.contacts = [];
  mount('home');
  expect(await screen.findByText(/No contacts yet/)).toBeTruthy();
});

/* Memory ↔ contact */
const entity = (over = {}) => ({ id: 'c1', type: 'Person', name: 'Ada Green', status: 'accepted', ...over }) as never;
const link = (e = entity()) => {
  const space = make('home');
  vi.spyOn(space, 'client').mockReturnValue(api as never);
  const view = render(<Link space={space} entity={e} />);
  return { space, ...view };
};
function Link({ space, entity }: { space: Space; entity: never }) {
  useSyncExternalStore(space.subscribe, space.revision);
  return <ContactLink space={space} entity={entity} />;
}

it('opens the contact card from a Memory person who has one', async () => {
  link();
  const open = await screen.findByText('Open contact card');
  expect(open.getAttribute('href')).toBe('/v2/contacts?space=home&id=c1');
  expect(screen.queryByText('Make a contact')).toBeNull();
});

it('makes a contact of a Memory person who has none, on the same entity', async () => {
  link(entity({ id: 'p9', name: 'Bo Brown' }));
  fireEvent.click(await screen.findByText('Make a contact'));
  await waitFor(() => expect(api.createContact).toHaveBeenCalledTimes(1));
  expect(api.createContact.mock.calls[0]![0]).toEqual({ kind: 'individual', name: 'Bo Brown', givenName: 'Bo', surname: 'Brown', entityId: 'p9' });
});

it('makes an organisation a contact of its own kind', async () => {
  link(entity({ id: 'o9', type: 'Organization', name: 'Maple Studio' }));
  fireEvent.click(await screen.findByText('Make a contact'));
  await waitFor(() => expect(api.createContact).toHaveBeenCalledWith({ kind: 'org', name: 'Maple Studio', entityId: 'o9' }));
});

it('offers nothing for a place, or to someone who may not write', async () => {
  const { unmount } = link(entity({ type: 'Place', id: 'pl' }));
  await act(async () => {});
  expect(screen.queryByText('Make a contact')).toBeNull();
  unmount();
  store.home!.canWrite = false;
  link(entity({ id: 'p9' }));
  await act(async () => {});
  expect(screen.queryByText('Make a contact')).toBeNull();
});

it('does not break a Memory profile when the contacts read answers with no list', async () => {
  store.home = { canWrite: true } as never;
  link();
  expect(await screen.findByText('Make a contact')).toBeTruthy();
});
