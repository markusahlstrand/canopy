import { act, cleanup, render, screen } from '@testing-library/react';
import { useContext } from 'react';
import { afterEach, expect, test } from 'vitest';
import type { Space } from '../data';
import { Corrections, Receipts, type Receipt } from '../memory/corrections';
import { FileDrafts, useKept } from './drafts';

afterEach(cleanup);
const space = { site: { slug: 'home', name: 'Home' }, client: () => ({}), saved() {}, refresh() {} } as unknown as Space;

let remember: (receipt: Receipt) => void;
function Peek() {
  remember = useContext(Receipts);
  return null;
}
function Facts() {
  return (
    <Corrections held={useKept<Receipt>(space, 'f1')}>
      <Peek />
    </Corrections>
  );
}

test('the way to undo a correction is still there after its section has gone, however late it arrives', () => {
  const page = (open: boolean) => <FileDrafts>{open && <Facts />}</FileDrafts>;
  const { rerender } = render(page(true));
  const answer = remember;
  rerender(page(false));
  act(() => answer({ space, fileId: 'f1', id: 'undo-1', message: 'Statement rejected' }));
  rerender(page(true));
  expect(screen.getByText(/Statement rejected/)).toBeTruthy();
});
