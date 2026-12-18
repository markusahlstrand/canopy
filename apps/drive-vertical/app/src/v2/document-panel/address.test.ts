import { describe, expect, it } from 'vitest';
import { readTarget, withTarget } from './address';

describe('the panel address', () => {
  const target = { space: 'home', fileId: 'f 1', versionId: 'v2', claimId: 'c' };
  it('round-trips a target through the address and leaves the rest alone', () => {
    const href = withTarget('/v2/memory/entity?space=home&id=e1#top', target);
    const url = new URL(href, 'http://x');
    expect(url.pathname).toBe('/v2/memory/entity');
    expect(url.searchParams.get('id')).toBe('e1');
    expect(url.hash).toBe('#top');
    expect(readTarget(url.searchParams)).toEqual(target);
  });
  it('replaces the open document and closes with null', () => {
    const open = withTarget('/v2/inbox', target);
    const next = withTarget(open, { space: 'work', fileId: 'g' });
    expect(readTarget(new URL(next, 'http://x').searchParams)).toEqual({ space: 'work', fileId: 'g' });
    expect(withTarget(next, null)).toBe('/v2/inbox');
  });
  it('needs both the space and the file', () => {
    expect(readTarget(new URLSearchParams('doc=a'))).toBeNull();
    expect(readTarget(new URLSearchParams('in=home'))).toBeNull();
  });
});
