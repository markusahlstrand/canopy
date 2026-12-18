import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reads, useReads, type Result, type Space } from './data';
import { DELAY, Loading, Pending, SectionLoading } from './loading';
import { Empty, ReadError } from './ui';

// The shapes draw themselves in a shadow root; here it matters only that they are there.
vi.mock('@awesome.me/webawesome/dist/components/skeleton/skeleton.js', () => ({}));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  // A loader that has just gone is remembered for a moment.
  vi.runAllTimers();
  vi.useRealTimers();
});
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const shown = () => document.querySelectorAll('.loading[data-shown]').length;

describe('Loading', () => {
  it('shows nothing until the delay has passed, then says what is loading', () => {
    render(<Loading as="rows">Loading folder…</Loading>);
    wait(DELAY - 1);
    expect(shown()).toBe(0);
    expect(screen.getByRole('status').textContent).toBe('');
    wait(1);
    expect(shown()).toBe(1);
    expect(screen.getByRole('status').textContent).toBe('Loading folder…');
  });

  it('never shows for a load that is done before the delay', () => {
    const { rerender } = render(<Loading />);
    wait(DELAY - 1);
    rerender(<p>Here</p>);
    wait(1000);
    expect(shown()).toBe(0);
  });

  it('shows at once when it takes over from a loader on screen, and waits again later', () => {
    const { rerender } = render(<SectionLoading section="tasks" />);
    wait(DELAY);
    rerender(<Loading key="next" as="table" />);
    expect(shown()).toBe(1);
    rerender(<p>Here</p>);
    wait(1000);
    rerender(<Loading key="later" />);
    expect(shown()).toBe(0);
  });

  it('is said once however many stand for it, and hides the shapes from a screen reader', () => {
    render(
      <>
        <Loading as="bar">Loading tasks…</Loading>
        <Loading as="table">Loading tasks…</Loading>
        <Loading quiet as="agenda">Loading events…</Loading>
      </>,
    );
    wait(DELAY);
    expect(screen.getAllByRole('status').map((s) => s.textContent)).toEqual(['Loading tasks…']);
    expect([...document.querySelectorAll('wa-skeleton')].every((bone) => bone.closest('[aria-hidden]'))).toBe(true);
  });

  it('lets the next one speak when the one that spoke is done', () => {
    const both = (first: boolean) => (
      <>
        {first && <Loading key="a">Loading files…</Loading>}
        <Loading key="b">Loading files…</Loading>
      </>
    );
    const { rerender } = render(both(true));
    wait(DELAY);
    rerender(both(false));
    expect(screen.getByRole('status').textContent).toBe('Loading files…');
  });
});

/** A space whose answers come when the test says. */
function space(name: string) {
  const landing = new Set<(r: Result<unknown>) => void>();
  const s = {
    site: { slug: name.toLowerCase(), name },
    watch: (_query: unknown, land: (r: Result<unknown>) => void) => {
      landing.add(land);
      return () => landing.delete(land);
    },
    refresh: () => {},
  } as unknown as Space;
  return { s, land: (r: Partial<Result<unknown>>) => landing.forEach((l) => l({ space: s, loading: false, ...r } as Result<unknown>)) };
}
function List({ spaces }: { spaces: Space[]; tick?: number }) {
  const rows = useReads(spaces, reads.listTasks({})) as unknown as Result<string[]>[];
  const names = rows.flatMap((r) => r.data ?? []);
  return (
    <>
      {rows.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Tasks" error={r.error} />
      ))}
      {names.map((n) => (
        <p key={n}>{n}</p>
      ))}
      <Pending of={rows} empty={!names.length} as="rows">
        Loading tasks…
      </Pending>
      {!names.length && rows.every((r) => !r.loading && !r.error) && <Empty>No tasks to show.</Empty>}
    </>
  );
}

describe('a list over several spaces', () => {
  function open() {
    const home = space('Home'),
      studio = space('Studio');
    let tick = 0;
    const all = [home.s, studio.s];
    const { rerender } = render(<List spaces={all} />);
    return { home, studio, all, draw: (spaces = all) => rerender(<List spaces={spaces} tick={++tick} />) };
  }

  it('shows what one space has while another is slow, and names the slow one', () => {
    const { home, studio, draw } = open();
    wait(DELAY);
    expect(document.querySelectorAll('.loading-rows')).toHaveLength(1);
    expect(screen.queryByText('No tasks to show.')).toBeNull();
    home.land({ data: ['Water the plants'] });
    draw();
    expect(screen.getByText('Water the plants')).toBeTruthy();
    expect(document.querySelector('.loading-rows')).toBeNull();
    wait(DELAY);
    expect(screen.getByRole('status').textContent).toBe('Still loading Studio');
    studio.land({ data: [] });
    draw();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps what is there through a refresh that fails, beside the error', () => {
    const { home, studio, draw } = open();
    home.land({ data: ['Water the plants'] });
    studio.land({ data: [] });
    draw();
    home.land({ error: 'Could not refresh' });
    draw();
    wait(1000);
    expect(screen.getByText('Water the plants')).toBeTruthy();
    expect(screen.getByText(/Could not refresh/)).toBeTruthy();
    expect(shown()).toBe(0);
  });

  it('forgets what a person may no longer read', () => {
    const { home, studio, draw } = open();
    home.land({ data: ['Water the plants'] });
    studio.land({ data: [] });
    draw();
    home.land({ error: 'No access', denied: true });
    draw();
    expect(screen.queryByText('Water the plants')).toBeNull();
  });

  it('replaces the shapes with the error when the first read fails', () => {
    const { home, studio, draw } = open();
    wait(DELAY);
    expect(shown()).toBe(1);
    home.land({ error: 'Could not refresh' });
    studio.land({ data: [] });
    draw();
    expect(shown()).toBe(0);
    expect(screen.getByText(/Home · Tasks · Could not refresh/)).toBeTruthy();
    expect(screen.queryByText('No tasks to show.')).toBeNull();
  });

  it('keeps the answers of the spaces that stay when the sidebar shows fewer or more', () => {
    const { home, studio, all, draw } = open();
    home.land({ data: ['Water the plants'] });
    studio.land({ data: ['Send the proofs'] });
    draw();
    draw([home.s]);
    expect(screen.getByText('Water the plants')).toBeTruthy();
    expect(screen.queryByText('Send the proofs')).toBeNull();
    draw(all);
    wait(DELAY);
    expect(screen.getByText('Water the plants')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Still loading Studio');
  });
});
