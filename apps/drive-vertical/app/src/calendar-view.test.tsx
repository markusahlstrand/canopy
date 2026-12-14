import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CalendarView, formOf, inputOf } from './calendar-view';
import { SaveFailures } from './save-status';
import type { CalendarEvent, Task } from './api';
import { instantOf, localTimeOf } from './schedule-dates';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const stamps = { createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', revision: 1 };
const event = (over: Partial<CalendarEvent> & { id: string; title: string }): CalendarEvent => ({
  notes: '', location: '', allDay: true, start: '2026-12-10', end: '2026-12-10', timeZone: null, ...stamps, ...over,
});
const task: Task = { id: 't1', title: 'Pay invoice', notes: '', status: 'needs-action', due: '2026-12-15', assignee: null, completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null, showFrom: null, showBefore: null, projectId: null, milestone: false, storeType: null, storeId: null, parentId: null, position: null, ...stamps };

function mockApi(events: CalendarEvent[], tasks: Task[], canWrite = true) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(JSON.stringify(event({ id: 'new', title: 'x' })));
    return new Response(JSON.stringify({ events, tasks, canWrite }));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('the calendar view', () => {
  it('reads the six weeks on screen and shows events and tasks due on their days', async () => {
    const fetch = mockApi([
      event({ id: 'e1', title: 'Trip to Lund', start: '2026-12-10', end: '2026-12-12' }),
      event({ id: 'e2', title: 'Call with Acme', allDay: false, start: instantOf('2026-12-10', '09:00'), end: instantOf('2026-12-10', '09:30') }),
    ], [task]);
    render(<CalendarView initialMonth="2026-12-01" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-11-30&to=2027-01-11', expect.anything()));

    const cells = await screen.findAllByRole('gridcell');
    expect(cells).toHaveLength(42);
    const tenth = cells[10]!, twelfth = cells[12]!, fifteenth = cells[15]!;
    expect(await within(tenth).findByText('Trip to Lund')).toBeTruthy();
    expect(within(tenth).getByText('Call with Acme')).toBeTruthy();
    expect(within(tenth).getByText('09:00')).toBeTruthy();
    // A three-day trip is on each of its days.
    expect(within(twelfth).getByText('Trip to Lund')).toBeTruthy();
    expect(within(fifteenth).getByText('Pay invoice')).toBeTruthy();
  });

  it('creates a timed event in the viewer’s time', async () => {
    const fetch = mockApi([], []);
    render(<CalendarView initialMonth="2026-12-01" />);
    fireEvent.click(await screen.findByRole('button', { name: 'New event' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Dinner' } });
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-12-05' } });
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-12-05' } });
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '19:00' } });
    fireEvent.change(screen.getByLabelText('End time'), { target: { value: '21:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/events', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/events' && init?.method === 'POST')![1]!.body as string);
    expect(body).toMatchObject({ title: 'Dinner', allDay: false, start: instantOf('2026-12-05', '19:00'), end: instantOf('2026-12-05', '21:00') });
  });

  it('puts a new event on its day before it is saved, and takes it off if saving fails', async () => {
    let refuse = () => {};
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => init?.method === 'POST'
      ? new Promise<Response>(resolve => { refuse = () => resolve(new Response(JSON.stringify({ detail: 'broken' }), { status: 500 })); })
      : Promise.resolve(new Response(JSON.stringify({ events: [], tasks: [], canWrite: true })))));
    render(<><SaveFailures /><CalendarView initialMonth="2026-12-01" /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'New event' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Dinner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const chip = screen.getByTitle('Dinner');
    expect(chip.hasAttribute('disabled')).toBe(true);
    expect(within(chip).getByText('Saving…')).toBeTruthy();
    refuse();
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByTitle('Dinner')).toBeNull();
  });

  it('offers no way to add an event to someone who can only read the space', async () => {
    mockApi([event({ id: 'e1', title: 'Trip' })], []);
    cleanup();
    mockApi([event({ id: 'e1', title: 'Trip' })], [], false);
    render(<CalendarView initialMonth="2026-12-01" />);
    expect(await screen.findAllByText('Trip')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New event' })).toBeNull();
  });
});

describe('the week and the day', () => {
  it('shows a week with its hours: a timed event at its time, all-day events and tasks above', async () => {
    const fetch = mockApi([
      event({ id: 'e1', title: 'Däckverkstan', allDay: false, start: instantOf('2026-12-01', '09:00'), end: instantOf('2026-12-01', '10:00') }),
      event({ id: 'e2', title: 'Office', start: '2026-11-30', end: '2026-12-04' }),
    ], [{ ...task, due: '2026-12-03' }]);
    render(<CalendarView initialDay="2026-12-01" initialMode="week" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-11-30&to=2026-12-07', expect.anything()));
    const tuesday = await screen.findByRole('list', { name: /1 December|December 1/ });
    expect(within(tuesday).getByText('Däckverkstan')).toBeTruthy();
    expect(within(tuesday).getByText('09:00–10:00')).toBeTruthy();
    // 9 in the morning is nine hours down.
    expect((within(tuesday).getByRole('listitem') as HTMLElement).style.top).toBe(`${9 * 48}px`);
    expect(within(screen.getByLabelText(/All day, .*(3 December|December 3)/)).getByText('Pay invoice')).toBeTruthy();
    expect(screen.getAllByText('Office').length).toBe(5);
  });

  it('steps a week at a time, and opens one day from its heading', async () => {
    const fetch = mockApi([], []);
    render(<CalendarView initialDay="2026-12-01" initialMode="week" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next week' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-12-07&to=2026-12-14', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: /Show .*(9 December|December 9)/ }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-12-09&to=2026-12-10', expect.anything()));
    expect(screen.getByRole('button', { name: 'Day' }).getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('canopy.calendar.mode')).toBe('day');
    fireEvent.click(screen.getByRole('button', { name: 'Next day' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-12-10&to=2026-12-11', expect.anything()));
    localStorage.clear();
  });

  it('starts a new event at the hour clicked', async () => {
    const fetch = mockApi([], []);
    render(<CalendarView initialDay="2026-12-01" initialMode="day" />);
    fireEvent.click(await screen.findByRole('button', { name: /New event on .* at 09:00/ }));
    expect((screen.getByLabelText('Start time') as HTMLInputElement).value).toBe('09:00');
    expect((screen.getByLabelText('End time') as HTMLInputElement).value).toBe('10:00');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Däckverkstan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/events', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/events' && init?.method === 'POST')![1]!.body as string);
    expect(body).toMatchObject({ title: 'Däckverkstan', start: instantOf('2026-12-01', '09:00'), end: instantOf('2026-12-01', '10:00') });
  });
});

describe('the event form', () => {
  it('starts an hour long from the time picked, into the next day late at night', () => {
    expect(formOf(undefined, '2026-12-05', '14:30')).toMatchObject({ startDate: '2026-12-05', startTime: '14:30', endDate: '2026-12-05', endTime: '15:30' });
    expect(formOf(undefined, '2026-12-05', '23:00')).toMatchObject({ startTime: '23:00', endDate: '2026-12-06', endTime: '00:00' });
    // The night the clocks go back (Europe and the US): still a span that can be saved.
    for (const day of ['2026-10-25', '2026-11-01']) {
      const form = formOf(undefined, day, '01:00');
      expect(form).toMatchObject({ startTime: '01:00', endTime: '02:00' });
      expect(inputOf({ ...form, title: 'x' })).not.toBeTypeOf('string');
    }
  });

  it('refuses a span that ends before it starts', () => {
    const form = formOf(undefined, '2026-12-05');
    expect(inputOf({ ...form, title: '' })).toBe('Give the event a title.');
    expect(inputOf({ ...form, title: 'x', startTime: '10:00', endTime: '09:00' })).toBe('The event has to end after it starts.');
    expect(inputOf({ ...form, title: 'x', allDay: true, startDate: '2026-12-06', endDate: '2026-12-05' })).toBe('The last day cannot be before the first.');
    expect(inputOf({ ...form, title: 'x', allDay: true })).toMatchObject({ allDay: true, start: '2026-12-05', end: '2026-12-05', timeZone: null });
  });

  it('opens a timed event at its local times', () => {
    const start = instantOf('2026-12-05', '19:00'), end = instantOf('2026-12-05', '21:30');
    const form = formOf(event({ id: 'e', title: 'Dinner', allDay: false, start, end }), '2026-12-01');
    expect(form).toMatchObject({ allDay: false, startDate: '2026-12-05', startTime: localTimeOf(new Date(start)), endTime: '21:30' });
  });
});
