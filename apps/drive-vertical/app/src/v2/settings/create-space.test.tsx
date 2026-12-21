import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SpaceList } from '../data';
import { STORAGE_CHOICES } from '../../create-space-flow';
import { CreateSpace } from './create-space';

const noop = async () => {};
function list(add = vi.fn()) {
  return { add, value: { change: () => {}, remove: noop, add } };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
/** A wa-input has no value in jsdom until it is given one; type the way the element reports it. */
function type(label: string, value: string) {
  const field = document.querySelector(`[label="${label}"]`) as HTMLInputElement;
  field.value = value;
  fireEvent.input(field);
}
/** What the platform answers, and what it was asked, by address. */
function platform(access: { canManage: boolean }, sites: unknown[] = []) {
  const asked: { url: string; init?: RequestInit }[] = [];
  let done = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      asked.push({ url, init });
      if (url === '/api/people/access') return json(access);
      if (url === '/api/site-requests') return json({ requests: done ? [{ id: 'r', name: 'Family', slug: 'family-1', status: 'done', error: null }] : [] });
      if (url === '/api/sites' && init?.method === 'POST') {
        done = true;
        return json({ id: 'r', name: 'Family', slug: 'family-1' });
      }
      if (url === '/api/sites') return json(sites);
      return json({});
    }),
  );
  return asked;
}
const open = () => fireEvent.click(screen.getByText('Create space'));
const mount = (add = vi.fn()) => render(<SpaceList.Provider value={list(add).value}><CreateSpace /></SpaceList.Provider>);

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows no button to someone who may not create spaces', async () => {
  const asked = platform({ canManage: false });
  mount();
  await waitFor(() => expect(asked.some((a) => a.url === '/api/people/access')).toBe(true));
  await act(async () => {});
  expect(screen.queryByText('Create space')).toBeNull();
});

it('shows no button when it cannot be told whether they may', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
  mount();
  await act(async () => {});
  expect(screen.queryByText('Create space')).toBeNull();
});

it('waits while offline and says why', async () => {
  platform({ canManage: true });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  mount();
  const button = await screen.findByText('Create space');
  expect(button.closest('wa-button')!.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/You are offline/)).toBeTruthy();
});

it('offers every storage choice the registry has, and asks only for what the chosen one needs', async () => {
  platform({ canManage: true });
  mount();
  fireEvent.click(await screen.findByText('Create space'));
  const group = within(screen.getByRole('group', { name: 'Storage' }));
  expect(group.getAllByRole('radio')).toHaveLength(STORAGE_CHOICES.length);
  for (const { title } of STORAGE_CHOICES) expect(group.getByText(title)).toBeTruthy();
  // Canopy's own storage needs no login.
  expect(document.querySelector('.login')).toBeNull();
  for (const choice of STORAGE_CHOICES.filter((c) => c.fields)) {
    fireEvent.click(group.getByLabelText(new RegExp(choice.title)));
    const fields = within(screen.getByRole('group', { name: choice.title }));
    for (const { label } of choice.fields!) expect(document.querySelector(`[label="${label}"]`)).toBeTruthy();
    expect(fields).toBeTruthy();
  }
});

it('creates a space, then lists it and offers to open it', async () => {
  const asked = platform({ canManage: true }, [{ slug: 'family-1', name: 'Family', current: false }]);
  const add = vi.fn();
  mount(add);
  fireEvent.click(await screen.findByText('Create space'));
  type('Space name', 'Family');
  const submit = document.querySelector('wa-button[type="submit"]')!;
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  fireEvent.submit(document.querySelector('form.create-space')!);
  await waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ slug: 'family-1', name: 'Family' })), { timeout: 5000 });
  const post = asked.find((a) => a.init?.method === 'POST')!;
  expect(JSON.parse(post.init!.body as string)).toMatchObject({ name: 'Family', settings: { name: 'Family', icon: 'folder' } });
  const link = (await screen.findByText('Open Family')) as HTMLAnchorElement;
  expect(link.getAttribute('href')).toBe('/v2/documents?space=family-1');
  // The dialog is gone; the button is back for another.
  expect(document.querySelector('form.create-space')).toBeNull();
  expect(screen.getByText('Create space')).toBeTruthy();
});

it('keeps the form and says what went wrong when the platform refuses', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/people/access') return json({ canManage: true });
      if (init?.method === 'POST') return new Response('Forbidden', { status: 403 });
      return json({ requests: [] });
    }),
  );
  mount();
  fireEvent.click(await screen.findByText('Create space'));
  type('Space name', 'Family');
  const submit = document.querySelector('wa-button[type="submit"]')!;
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  fireEvent.submit(document.querySelector('form.create-space')!);
  await screen.findByRole('alert');
  expect((document.querySelector('[label="Space name"]') as HTMLInputElement).value).toBe('Family');
});

it('starts empty and editable when opened again after a space was made', async () => {
  platform({ canManage: true }, [{ slug: 'family-1', name: 'Family', current: false }]);
  mount();
  fireEvent.click(await screen.findByText('Create space'));
  type('Space name', 'Family');
  const submit = document.querySelector('wa-button[type="submit"]')!;
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  fireEvent.submit(document.querySelector('form.create-space')!);
  await screen.findByText('Open Family', undefined, { timeout: 5000 });
  fireEvent.click(screen.getByText('Create space'));
  const name = document.querySelector('[label="Space name"]') as HTMLInputElement;
  expect(name.value ?? '').toBe('');
  expect(name.hasAttribute('disabled')).toBe(false);
  expect(screen.queryByText('Space created.')).toBeNull();
});

it('keeps the dialog and offers another look when the new space is not in the list yet', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    platform({ canManage: true }, []);
    const add = vi.fn();
    mount(add);
    fireEvent.click(await screen.findByText('Create space'));
    type('Space name', 'Family');
    const submit = document.querySelector('wa-button[type="submit"]')!;
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
    fireEvent.submit(document.querySelector('form.create-space')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await screen.findByText('The space was created, but it is not in your list yet.');
    expect(add).not.toHaveBeenCalled();
    expect(screen.queryByText(/is ready/)).toBeNull();
    expect(screen.getByText('Check again')).toBeTruthy();
    expect(document.querySelector('form.create-space')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
