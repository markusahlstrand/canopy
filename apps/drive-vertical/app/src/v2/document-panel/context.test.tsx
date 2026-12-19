import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DocPanelProvider, useDocPanel, type DocSource } from './context';

let panel: NonNullable<ReturnType<typeof useDocPanel>>;
function Peek() {
  panel = useDocPanel()!;
  return null;
}
const mount = () =>
  render(
    <DocPanelProvider spaces={[]}>
      <Peek />
    </DocPanelProvider>,
  );
const file = (fileId: string): DocSource => ({ space: 'home', fileId, listed: true });
const doc = () => new URLSearchParams(location.search).get('doc');

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/v2/documents?space=home&folder=root');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

test('the size is beside the list until chosen otherwise, and is kept under the name v1 uses', () => {
  const first = mount();
  expect(panel.mode).toBe('split');
  act(() => panel.setMode('full'));
  expect(localStorage.getItem('canopy.previewMode')).toBe('full');
  first.unmount();
  mount();
  expect(panel.mode).toBe('full');
});

test('a list is taken as what to step between only when the open document is in it', () => {
  history.replaceState(null, '', '/v2/documents?space=home&folder=root&doc=b&in=home');
  mount();
  expect(panel.sources).toEqual([{ space: 'home', fileId: 'b' }]);
  act(() => panel.offer([file('x'), file('y')]));
  expect(panel.sources).toHaveLength(1);
  act(() => panel.offer([file('a'), file('b')]));
  expect(panel.sources.map((s) => s.fileId)).toEqual(['a', 'b']);
  expect(panel.current?.listed).toBe(true);
});

test('the source of a fact is not taken for a file of the list', () => {
  history.replaceState(null, '', '/v2/documents?doc=b&in=home&claim=c1');
  mount();
  act(() => panel.offer([file('a'), file('b')]));
  expect(panel.sources).toHaveLength(1);
});

test('an unfinished fact asks before its document is left', () => {
  mount();
  act(() => panel.open(file('a')));
  document.body.insertAdjacentHTML('beforeend', '<aside class="doc-panel"><fieldset class="fact-form"></fieldset></aside>');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  act(() => panel.open(file('b')));
  act(() => panel.close());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(doc()).toBe('a');
  confirm.mockReturnValue(true);
  act(() => panel.open(file('b')));
  expect(doc()).toBe('b');
});

test('another fact or version of the same file does not ask: its form stays where it is', () => {
  mount();
  act(() => panel.open(file('a')));
  document.body.insertAdjacentHTML('beforeend', '<aside class="doc-panel"><fieldset class="fact-form"></fieldset></aside>');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  act(() => panel.open({ space: 'home', fileId: 'a', claimId: 'c1' }));
  act(() => panel.open({ space: 'home', fileId: 'a', versionId: 'v1' }));
  expect(confirm).not.toHaveBeenCalled();
  expect(new URLSearchParams(location.search).get('v')).toBe('v1');
  // The same file id in another space is another document.
  act(() => panel.open({ space: 'studio', fileId: 'a' }));
  expect(confirm).toHaveBeenCalledTimes(1);
});
