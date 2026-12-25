import { describe, expect, it, vi } from 'vitest';
import type { DriveClient } from '../api.generated';
import { joined, readPage, type Article } from './pages';

const article = (id: string) => ({ id }) as Article;

describe('reading feeds a page at a time', () => {
  it('asks for articles only, by rank or by time, and goes on from the cursor', async () => {
    const relevantThreads = vi.fn(async () => ({ worth: [article('a')], next: 'on' }));
    const listMessageThreads = vi.fn(async () => ({ entries: [article('b')], next: null }));
    const api = { relevantThreads, listMessageThreads } as unknown as DriveClient;
    expect(await readPage(api, 'For you')).toEqual({ entries: [{ id: 'a' }], next: 'on' });
    expect(relevantThreads).toHaveBeenCalledWith({ provider: 'canopy.feed', limit: 20, held: 0 });
    expect(await readPage(api, 'Newest', 'c')).toEqual({ entries: [{ id: 'b' }], next: null });
    expect(listMessageThreads).toHaveBeenCalledWith({ provider: 'canopy.feed', limit: 20, after: 'c', away: false });
  });

  it('shows an article that moved between two readings once, where it was', () => {
    expect(joined([article('a'), article('b')], [article('b'), article('c')]).map((a) => a.id)).toEqual(['a', 'b', 'c']);
  });
});
