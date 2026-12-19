import { expect, test } from 'vitest';
import { dropped } from './uploads';

const item = (name: string, folder = false) => ({
  kind: 'file',
  getAsFile: () => new File(['x'], name),
  webkitGetAsEntry: () => ({ isDirectory: folder }),
});
const transfer = (items: unknown[], files: File[] = []) => ({ items, files }) as unknown as DataTransfer;

test('a dropped folder is counted and left out, the files beside it are kept', () => {
  const { files, folders } = dropped(transfer([item('Photos', true), item('Plan.txt'), item('Notes.txt')]));
  expect(files.map((f) => f.name)).toEqual(['Plan.txt', 'Notes.txt']);
  expect(folders).toBe(1);
});
test('text dragged in is not a file', () => {
  const text = { kind: 'string', getAsFile: () => null };
  expect(dropped(transfer([text, item('Plan.txt')]))).toMatchObject({ folders: 0, files: [{ name: 'Plan.txt' }] });
});
test('without items the plain file list is used', () => {
  const { files, folders } = dropped(transfer([], [new File(['x'], 'Old.txt')]));
  expect(files.map((f) => f.name)).toEqual(['Old.txt']);
  expect(folders).toBe(0);
});
