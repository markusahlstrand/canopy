import { describe, expect, it } from 'vitest';
import { spaceSettingsSchema, type SpaceSettings } from '../../../../src/space-settings';
import { deleting, looksOf, mergeLooks, rebase } from './space-changes';

const stored: SpaceSettings = {
  name: 'Maple Studio', icon: 'folder', color: '#3b82f6', autoLabel: true, extractEntities: true,
  categories: [{ id: 'invoice', name: 'Invoice', hint: 'Bills' }],
  views: [{ id: 'by-year', name: 'By year', groupBy: ['year', 'category'] }],
  defaultView: 'by-year',
};
const base = looksOf(stored);

describe('saving a space’s name, icon and color', () => {
  it('sends back every setting the page does not show, as just read', () => {
    const merged = mergeLooks(base, { ...base, name: 'Maple Workshop', color: '#10b981' }, stored);
    expect(merged).toEqual({ settings: { ...stored, name: 'Maple Workshop', color: '#10b981' } });
    // What the server parses it into keeps them all too.
    expect('settings' in merged && spaceSettingsSchema.parse(merged.settings)).toEqual({ ...stored, name: 'Maple Workshop', color: '#10b981' });
  });
  it('keeps what someone else saved in the fields left alone', () => {
    const now = { ...stored, icon: 'star' as const, autoLabel: undefined, categories: [{ id: 'receipt', name: 'Receipt' }] };
    expect(mergeLooks(base, { ...base, name: 'Maple Workshop' }, now)).toEqual({ settings: { ...now, name: 'Maple Workshop' } });
  });
  it('saves nothing over a field someone else changed meanwhile', () => {
    expect(mergeLooks(base, { ...base, name: 'Mine', icon: 'home' }, { ...stored, name: 'Theirs' })).toEqual({ conflict: ['name'] });
  });
  it('keeps, after a conflict, only what the person changed, and takes the rest as it is now', () => {
    const now = { ...stored, name: 'Theirs', icon: 'star' as const };
    const retry = rebase(base, { ...base, name: 'Mine' }, looksOf(now));
    expect(retry).toEqual({ name: 'Mine', icon: 'star', color: '#3b82f6' });
    // Saved again, the other person's icon is not replaced by the old one.
    expect(mergeLooks(looksOf(now), retry, now)).toEqual({ settings: { ...now, name: 'Mine' } });
  });
  it('lets it through when both chose the same', () => {
    expect(mergeLooks(base, { ...base, name: 'Same' }, { ...stored, name: 'Same' })).toHaveProperty('settings.name', 'Same');
  });
  it('reads a space without settings as the server’s defaults', () => {
    expect(looksOf({ name: 'Home' })).toEqual({ name: 'Home', icon: 'folder', color: '#3b82f6' });
  });
});

describe('what the delete dialog says', () => {
  const source = { provider: 'example.source', connectionId: 'c', account: 'a', folder: '', canUpload: true, boundAt: '2026-05-01T08:00:00Z' };
  const text = (read?: Parameters<typeof deleting>[1]) => deleting('Maple', read).join(' ');
  it('speaks of connected storage only where there is some, or may be', () => {
    expect(text({ source: null } as never)).not.toContain('storage');
    expect(text()).toContain('Nothing is deleted or changed on storage');
    expect(text({ source, waiting: 2 } as never)).toContain('does not remove the login');
    expect(text({ source, waiting: 2 } as never)).toContain('2 files still waiting');
    expect(text({ source } as never)).not.toContain('waiting');
  });
});
