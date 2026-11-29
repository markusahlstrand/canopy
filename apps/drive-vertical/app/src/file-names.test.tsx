import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FileNames, nameProblem } from './file-names';
import { nameHint } from './names';
import { PreviewPanel } from './preview';
import type { DriveFile } from './api';

const base: DriveFile = {
  id: 'f1', folder_id: 'root', name: 'Scan_20261103_142233.pdf', current_version_id: 'v1',
  created_at: '2026-11-03T00:00:00Z', updated_at: '2026-11-03T00:00:00Z', deleted_at: null,
};
const suggested: DriveFile = { ...base, suggested_name: 'Telia invoice 2026-11.pdf', suggested_version_id: 'v1', pinned_name: null, original_name: null };

/** Answers each PUT with the file as the scope would leave it, and records what was sent. */
function stubScope(file: DriveFile) {
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { name: string | null };
    sent.push(body);
    return new Response(JSON.stringify({ fileId: file.id, file: { ...file, pinned_name: body.name }, changed: true }));
  }));
  return sent;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('FileNames', () => {
  it('shows Document AI\'s suggestion with the file\'s own name beside it, and keeps it on request', async () => {
    const sent = stubScope(suggested);
    const onNamed = vi.fn();
    render(<FileNames file={suggested} canWrite onNamed={onNamed} />);
    const section = screen.getByRole('region', { name: 'Name' });
    expect(within(section).getByText('Telia invoice 2026-11.pdf')).toBeTruthy();
    expect(within(section).getByText('Suggested by Document AI.')).toBeTruthy();
    expect(within(section).getByText('Scan_20261103_142233.pdf')).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Keep this name' }));
    await flush();
    expect(sent).toEqual([{ name: 'Telia invoice 2026-11.pdf', source: 'person' }]);
    expect(onNamed).toHaveBeenCalledWith(expect.objectContaining({ pinned_name: 'Telia invoice 2026-11.pdf' }));
  });

  it('pins a typed name, refusing one with a path in it', async () => {
    const sent = stubScope(suggested);
    render(<FileNames file={suggested} canWrite />);
    fireEvent.click(screen.getByRole('button', { name: 'Set name…' }));
    const input = screen.getByRole('textbox', { name: 'Name to show' }) as HTMLInputElement;
    expect(input.value).toBe('Telia invoice 2026-11.pdf');
    fireEvent.change(input, { target: { value: 'Bills/Telia.pdf' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('A name cannot contain / or \\.');
    fireEvent.change(input, { target: { value: '  Telia November.pdf ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flush();
    expect(sent).toEqual([{ name: 'Telia November.pdf', source: 'person' }]);
  });

  it('clears a pin, and offers the suggestion when it differs from the pin', async () => {
    const pinned = { ...suggested, pinned_name: 'Phone bill.pdf' };
    const sent = stubScope(pinned);
    render(<FileNames file={pinned} canWrite />);
    expect(screen.getByText('Set by a person; Document AI leaves it.')).toBeTruthy();
    expect(screen.getByText('Telia invoice 2026-11.pdf')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await flush();
    expect(sent).toEqual([{ name: null, source: 'person' }, { name: null, source: 'person' }]);
  });

  it('renames the file itself to its better name where the space allows it', async () => {
    const pinned = { ...suggested, pinned_name: 'Phone bill' };
    const calls: [string, string | undefined, unknown][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify({ ...pinned, name: 'Phone bill.pdf', pinned_name: 'Phone bill.pdf', original_name: pinned.name }));
    }));
    const onRenamed = vi.fn();
    render(<FileNames file={pinned} canWrite canRename onRenamed={onRenamed} />);
    // The pin was typed without the extension; the file name it becomes keeps the file's.
    expect(screen.getByText('Downloads are saved as Phone bill.pdf. The file itself is still called Scan_20261103_142233.pdf.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rename file to this' }));
    await flush();
    expect(calls).toEqual([['/api/files/f1', 'PATCH', { name: 'Phone bill.pdf' }]]);
    expect(onRenamed).toHaveBeenCalledWith(expect.objectContaining({ name: 'Phone bill.pdf', original_name: 'Scan_20261103_142233.pdf' }));
  });

  it('shows why a rename was refused, and offers none in a connected space or once the names agree', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ title: 'Conflict', detail: "this folder already has a 'Telia invoice 2026-11.pdf'" }), { status: 409 })));
    const view = render(<FileNames file={suggested} canWrite canRename />);
    fireEvent.click(screen.getByRole('button', { name: 'Rename file to this' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('already has');
    view.rerender(<FileNames file={suggested} canWrite canRename={false} />);
    expect(screen.queryByRole('button', { name: 'Rename file to this' })).toBeNull();
    view.rerender(<FileNames file={{ ...suggested, name: 'Telia invoice 2026-11.pdf' }} canWrite canRename />);
    expect(screen.queryByRole('button', { name: 'Rename file to this' })).toBeNull();
  });

  it('drops a save that answers after the panel moved to another file', async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    const onNamed = vi.fn();
    const view = render(<FileNames file={suggested} canWrite onNamed={onNamed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Keep this name' }));
    // The person opens another file while the save for the first is on the wire.
    const other: DriveFile = { ...base, id: 'f2', name: 'other.pdf' };
    view.rerender(<FileNames file={other} canWrite onNamed={onNamed} />);
    answer(new Response(JSON.stringify({ fileId: 'f1', file: { ...suggested, pinned_name: 'Telia invoice 2026-11.pdf' }, changed: true })));
    await flush();
    expect(onNamed).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers nothing to change to someone who may only read the file', () => {
    render(<FileNames file={suggested} canWrite={false} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says the original name a renamed file came with', () => {
    render(<FileNames file={{ ...base, name: 'Board meeting.txt', pinned_name: 'Board meeting.txt', original_name: '20261129_093011.txt' }} canWrite />);
    expect(screen.getByText('Original name')).toBeTruthy();
    expect(screen.getByText('20261129_093011.txt')).toBeTruthy();
    expect(screen.queryByText('File name')).toBeNull();
  });
});

describe('names', () => {
  it('validates a name to pin', () => {
    expect(nameProblem(' ')).toBe('Type a name.');
    expect(nameProblem('..')).toBe('Choose another name.');
    expect(nameProblem('x'.repeat(201))).toBe('Use at most 200 characters.');
    expect(nameProblem('Fine name.pdf')).toBeNull();
  });

  it('says in the tooltip what the other names are', () => {
    const row = { name: 'Lease.pdf', betterName: 'Lease.pdf', originalName: 'DOC-1.pdf', betterNameSource: 'person' as const };
    expect(nameHint(row, 'better')).toBe('Original name: DOC-1.pdf');
    expect(nameHint(row, 'original')).toBe('Better name: Lease.pdf');
    expect(nameHint({ name: 'a.pdf' }, 'better')).toBe('');
  });
});

describe('PreviewPanel and a name save', () => {
  it('keeps a pinned name when a read asked before the pin lands after it', async () => {
    const version = { id: 'v1', file_id: 'f1', source: 'blob', blob_ref: 'b', mime: 'application/octet-stream', size: 3, created_at: base.created_at, keep: 0 };
    let held: ((response: Response) => void) | null = null;
    let fileReads = 0;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
      if (url.endsWith('/plugins')) return json({ plugins: [] });
      if (url.endsWith('/details')) return json({ fileId: 'f1', description: '', labels: [], revision: 0, canWrite: true });
      if (url.endsWith('/graph')) return json({ claims: [], entities: [] });
      if (url.endsWith('/display-name')) {
        const { name } = JSON.parse(String(init?.body)) as { name: string };
        return json({ fileId: 'f1', file: { ...suggested, pinned_name: name }, changed: true });
      }
      if (url.endsWith('/files/f1')) {
        // The first read opens the panel; the second, asked by a listing change, is held on the wire.
        if (++fileReads === 1) return json({ file: suggested, version, canWrite: true });
        return new Promise<Response>((resolve) => { held = resolve; });
      }
      return json({});
    }));
    const props = { fileId: 'f1', onClose: () => {}, onError: () => {} };
    const view = render(<PreviewPanel {...props} listed={{ name: suggested.name, currentVersionId: 'v1' }} />);
    await screen.findByRole('heading', { name: 'Telia invoice 2026-11.pdf' });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    // The listing moves on (a rename elsewhere, say): the panel asks for the file again.
    view.rerender(<PreviewPanel {...props} listed={{ name: 'renamed elsewhere.pdf', currentVersionId: 'v1' }} />);
    await flush();
    expect(held).not.toBeNull();
    // While that read is out, the person keeps the file's own name.
    fireEvent.click(await screen.findByRole('button', { name: "keep the file's own name" }));
    await flush();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Scan_20261103_142233.pdf');
    // The read asked before the pin answers with the names as they were then.
    held!(new Response(JSON.stringify({ file: suggested, version, canWrite: true })));
    await flush();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Scan_20261103_142233.pdf');
  });
});
