import { expect, it } from 'vitest';
import { landed, type DrivePatch } from './drive-writes';

it('draws a change the server made, and none that was only sent on to the space’s storage', () => {
  const folder = { id: 'new', parent_id: 'root', name: 'New', path: 'New' };
  const patches: DrivePatch[] = [
    { kind: 'rename', id: 'f1', name: 'b.txt', isFolder: false }, { kind: 'move', id: 'f1', to: 'docs' }, { kind: 'new-folder', folder: { ...folder, empty: true } },
  ];
  for (const patch of patches) {
    expect(landed(patch, folder)).toMatchObject({ kind: patch.kind });
    expect(landed(patch, { ...folder, change: { id: 'c1', state: 'sending' } })).toBeNull();
  }
  expect(landed(patches[0]!, undefined)).toEqual(patches[0]);
});
