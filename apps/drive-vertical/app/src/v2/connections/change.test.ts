import { expect, it } from 'vitest';
import { disconnecting, placeOf, replacing, type SourceRead } from './change';

const a3doc = (extra: Partial<SourceRead> = {}, canUpload = true): SourceRead => ({
  source: { provider: 'canopy.a3doc', connectionId: 'c1', account: 'birch', user: 'ada', folder: 'Invoices', canUpload, boundAt: '2026-05-01T08:00:00Z' },
  ...extra,
});
const to = (folder: string, same = true) => ({ provider: 'canopy.a3doc', same, folder });
const text = (warning: ReturnType<typeof replacing>) => warning?.lines.join('\n');

it('asks nothing for a first connection, or for signing in to the same place however the folder is typed', () => {
  expect(replacing('Birch', { source: null }, to('Invoices'))).toBeNull();
  expect(replacing('Birch', a3doc(), to('Invoices'))).toBeNull();
  expect(replacing('Birch', a3doc(), to(' /Invoices/ '))).toBeNull();
  expect(placeOf(a3doc())).toBe(placeOf({ source: { ...a3doc().source!, folder: '/Invoices', boundAt: 'later' } }));
});

it('warns before another folder, and says what becomes of files on their way', () => {
  const warning = replacing('Birch', a3doc({ waiting: 2 }), to(''))!;
  expect(warning.confirm).toBe('Change folder');
  expect(text(warning)).toContain('reads every folder instead of the folder “Invoices”');
  expect(text(warning)).toContain('Every file already here stays.');
  expect(text(warning)).toContain('2 files are waiting to be sent to a3doc. Anything not yet sent to a3doc stops.');
  // Nothing was ever on its way where the a3doc user can only read.
  expect(text(replacing('Birch', a3doc({}, false), to('Tax')))).not.toContain('sent');
});

it('warns before another account or provider, and that nothing goes until the new one works', () => {
  expect(text(replacing('Birch', a3doc(), to('Invoices', false)))).toContain('reads another a3doc account instead of a3doc · birch');
  const qonto = replacing('Birch', a3doc(), { provider: 'canopy.qonto', same: false, folder: '' });
  expect(text(qonto)).toContain('reads Qonto instead of a3doc · birch');
  expect(text(qonto)).toContain('Nothing is replaced until the new one works.');
  expect(text(qonto)).toContain('Nothing changes in a3doc or Qonto.');
});

it('says what disconnecting leaves behind', () => {
  expect(text(disconnecting('Birch', a3doc({ waiting: 1 })))).toContain('1 file is waiting to be sent to a3doc.');
  expect(text(disconnecting('Birch', a3doc()))).toContain('Every file and folder stays in Birch.');
  const qonto = disconnecting('Maple', { source: { ...a3doc().source!, provider: 'canopy.qonto' } });
  expect(qonto.title).toBe('Disconnect Maple from Qonto');
  expect(text(qonto)).not.toContain('a3doc');
});
