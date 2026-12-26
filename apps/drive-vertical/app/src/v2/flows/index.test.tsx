import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DeliveryView, FlowView } from '../../api';

const api = vi.hoisted(() => ({ listFlows: vi.fn(), flowDeliveries: vi.fn(), saveFlow: vi.fn(), runFlow: vi.fn(), previewFlow: vi.fn(), getSpaceViews: vi.fn() }));
vi.mock('../../api', async (original) => ({ ...(await original<typeof import('../../api')>()), ...api }));
vi.mock('../ui', async (original) => ({ ...(await original<typeof import('../ui')>()), PageActions: () => null }));
import { readLocation, RouteContext, useLocation } from '../route';
import Flows from './index';

const graph = (on = 'arrived') => ({
  nodes: [
    { id: 't', type: 'trigger', on, spaces: ['home'], position: { x: 0, y: 0 } },
    { id: 'c', type: 'copy', space: 'books', folderId: 'root', alsoIn: [], position: { x: 0, y: 0 } },
  ],
  edges: [{ from: 't', to: 'c', branch: 'next' }],
  versions: 'first',
});
const flow = (over: Record<string, unknown> = {}) =>
  ({
    id: 'f1', name: 'File invoices', enabled: true, graph: graph(), failures: 0, pausedReason: null,
    spaces: [{ slug: 'home', name: 'Home', watch: true, write: false }, { slug: 'books', name: 'Accounts', watch: false, write: true }],
    ...over,
  }) as unknown as FlowView;
const delivery = (over: Record<string, unknown> = {}) =>
  ({ flowId: 'f1', flowName: 'File invoices', space: 'home', fileId: 'a', versionId: 'v1', fileName: 'Lease.pdf', state: 'done', detail: {}, attempts: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', ...over }) as unknown as DeliveryView;
const owned = [{ slug: 'home', name: 'Home', a3doc: false }, { slug: 'books', name: 'Accounts', a3doc: false }];
const space = (slug: string) => ({ site: { slug, name: slug } }) as never;
const mount = (filter = 'All', visible = ['home', 'books']) => render(
  <RouteContext.Provider value={readLocation('/flows')}>
    <Flows visible={visible.map(space)} filter={filter} day="2026-12-21" />
  </RouteContext.Provider>,
);

beforeEach(() => {
  api.listFlows.mockResolvedValue({ flows: [flow()], spaces: owned });
  api.flowDeliveries.mockImplementation(async ({ state }: { state?: string } = {}) =>
    state === 'proposed' ? [delivery({ state: 'proposed', fileId: 'p1' }), delivery({ state: 'proposed', fileId: 'p2' })] : [delivery({ state: 'failed', fileId: 'x', fileName: 'Broken.pdf', detail: { error: 'No access' } }), delivery()],
  );
  api.getSpaceViews.mockResolvedValue({ views: [], categories: [] });
  api.saveFlow.mockResolvedValue({});
  api.runFlow.mockResolvedValue({ started: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('lists each flow with what it does, the spaces it touches, and how they are used', async () => {
  mount();
  const card = (await screen.findByRole('heading', { name: 'File invoices' })).closest('li')!;
  expect(card.textContent).toContain('When a document arrives in Home');
  const spaces = within(within(card).getByRole('list', { name: 'Spaces File invoices uses' }));
  expect(spaces.getByText(/Home/).textContent).toContain('watches');
  expect(spaces.getByText(/Accounts/).textContent).toContain('copies in');
});

it('shows recent runs with their state and why one failed', async () => {
  mount();
  const card = (await screen.findByRole('heading', { name: 'File invoices' })).closest('li')!;
  const runs = within(card).getByText('Broken.pdf').closest('li')!;
  expect(runs.textContent).toContain('Failed');
  expect(runs.textContent).toContain('No access');
  expect(within(card).getByText('Lease.pdf').closest('li')!.textContent).toContain('Done');
});

it('links to the flow’s approvals in Inbox, counting them, and to its editor', async () => {
  mount();
  const card = (await screen.findByRole('heading', { name: 'File invoices' })).closest('li')!;
  expect(within(card).getByText('2 approvals waiting for you').getAttribute('href')).toBe('/inbox?flow=f1');
  expect(within(card).getByRole('link', { name: /^Edit ?File invoices$/ }).getAttribute('href')).toBe('/flows/f1');
  expect(within(card).getByRole('link', { name: /^Make a copy ?of File invoices$/ }).getAttribute('href')).toBe('/flows/new?from=f1');
});

it('switches a flow off by saving it again, whole, and reads again', async () => {
  mount();
  await screen.findByRole('heading', { name: 'File invoices' });
  const toggle = document.querySelector('wa-switch') as unknown as HTMLInputElement;
  // Not a defined element in jsdom: React leaves its state as an attribute.
  expect(toggle.hasAttribute('checked')).toBe(true);
  toggle.checked = false;
  fireEvent.change(toggle);
  await waitFor(() => expect(api.saveFlow).toHaveBeenCalledWith({ id: 'f1', name: 'File invoices', enabled: false, graph: graph() }));
  await waitFor(() => expect(api.listFlows).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('File invoices is off.')).toBeTruthy();
});

it('says what a flow switched on can copy to more people', async () => {
  api.listFlows.mockResolvedValue({ flows: [flow({ enabled: false })], spaces: owned });
  api.saveFlow.mockResolvedValue({ ...flow(), warnings: ['Only owners see “Bank” in Home.'] });
  mount();
  await screen.findByRole('heading', { name: 'File invoices' });
  const toggle = document.querySelector('wa-switch') as unknown as HTMLInputElement;
  toggle.checked = true;
  fireEvent.change(toggle);
  expect(await screen.findByText(/File invoices is on\. Only owners see “Bank” in Home\./)).toBeTruthy();
});

it('says it too for one saved in the editor', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  api.previewFlow.mockResolvedValue({ matches: [], matched: 0, uncertain: 0, reach: {}, maybe: {}, scanned: 0, truncated: false });
  api.saveFlow.mockResolvedValue({ ...flow(), warnings: ['Only owners see “Bank” in Home.'] });
  history.replaceState(null, '', '/flows/f1');
  const Routed = () => (
    <RouteContext.Provider value={useLocation()}>
      <Flows visible={['home', 'books'].map(space)} filter="All" day="2026-12-21" />
    </RouteContext.Provider>
  );
  render(<Routed />);
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'File bills' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Edit flow' }));
  expect((await screen.findByText(/^File bills is saved\./)).textContent).toBe('File bills is saved. Only owners see “Bank” in Home.');
});

it('says it as well when the flow is saved but its run does not start', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  api.previewFlow.mockResolvedValue({ matches: [{ space: 'home', fileId: 'a', name: 'S.pdf', folderPath: '', category: null, needsAnswer: false, handled: false }], matched: 1, uncertain: 0, reach: {}, maybe: {}, scanned: 1, truncated: false });
  api.saveFlow.mockResolvedValue({ ...flow(), warnings: ['Only owners see “Bank” in Home.'] });
  api.runFlow.mockRejectedValue(new Error('Could not start.'));
  render(
    <RouteContext.Provider value={readLocation('/flows/f1')}>
      <Flows visible={['home', 'books'].map(space)} filter="All" day="2026-12-21" />
    </RouteContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('checkbox', { name: /Act on these too when I save/ }, { timeout: 3000 }));
  fireEvent.submit(screen.getByRole('form', { name: 'Edit flow' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not start. Only owners see “Bank” in Home.');
});

it('runs a flow over the documents already there', async () => {
  mount();
  await screen.findByRole('heading', { name: 'File invoices' });
  fireEvent.click(screen.getByText('Run now'));
  await waitFor(() => expect(api.runFlow).toHaveBeenCalledWith('f1'));
  expect(await screen.findByText(/is looking at the documents already there/)).toBeTruthy();
});

it('cannot run a flow that is off or on a schedule', async () => {
  api.listFlows.mockResolvedValue({ flows: [flow({ id: 'off', name: 'Off', enabled: false }), flow({ id: 'timed', name: 'Timed', graph: graph('schedule') })], spaces: owned });
  mount();
  await screen.findByRole('heading', { name: 'Off' });
  const buttons = screen.getAllByText('Run now').map((b) => b.closest('wa-button')!);
  expect(buttons.every((b) => b.hasAttribute('disabled'))).toBe(true);
});

it('leaves a flow alone for someone who does not own every space it touches', async () => {
  api.listFlows.mockResolvedValue({ flows: [flow()], spaces: [owned[0]] });
  mount();
  await screen.findByRole('heading', { name: 'File invoices' });
  expect(document.querySelector('wa-switch')!.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Run now').closest('wa-button')!.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('link', { name: /^Edit/ })).toBeNull();
  expect(screen.getByText(/Only someone who owns every space/)).toBeTruthy();
});

it('says so when a refusal comes back, and does not say it was switched', async () => {
  api.saveFlow.mockRejectedValue(new Error("Only someone who owns the space 'books' can use it in a flow."));
  mount();
  await screen.findByRole('heading', { name: 'File invoices' });
  const toggle = document.querySelector('wa-switch') as unknown as HTMLInputElement;
  toggle.checked = false;
  fireEvent.change(toggle);
  expect((await screen.findByRole('alert')).textContent).toContain('Only someone who owns the space');
  expect(screen.queryByText('File invoices is off.')).toBeNull();
});

it('says a flow is paused, and why', async () => {
  api.listFlows.mockResolvedValue({ flows: [flow({ pausedReason: 'The copy folder is gone.' })], spaces: owned });
  mount();
  expect((await screen.findByRole('alert')).textContent).toContain('The copy folder is gone.');
});

it('narrows to the spaces the sidebar shows, and says when none match', async () => {
  mount('Work', ['elsewhere']);
  expect(await screen.findByText('No flow touches the spaces shown.')).toBeTruthy();
});

it('says there are no flows yet', async () => {
  api.listFlows.mockResolvedValue({ flows: [], spaces: owned });
  mount();
  expect(await screen.findByText('No flows yet.')).toBeTruthy();
});

it('shows why the list could not be read, with a way to try again', async () => {
  api.listFlows.mockRejectedValueOnce(new Error('Offline'));
  mount();
  expect((await screen.findByRole('alert')).textContent).toContain('Offline');
  await act(async () => {});
  fireEvent.click(screen.getByText('Refresh'));
  expect(await screen.findByRole('heading', { name: 'File invoices' })).toBeTruthy();
});
