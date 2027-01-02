import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { isMarkdown, isProse, lineEnd } from './code';
import { isEditable } from './state';

const through = (text: string) => EditorState.create({ doc: text, extensions: EditorState.lineSeparator.of(lineEnd(text)) }).sliceDoc();

describe('the text editor', () => {
  it('gives back every line end as it was', () => {
    for (const text of ['', 'one', 'a\nb\n', 'a\r\nb\r\n', '\r\n\r\n', 'a\r\nb\nc', '\na\r\n', 'old\rmac', 'a\r\r\nb', '\u2028a\n\u{1F41D}']) expect(through(text)).toBe(text);
  });
  it('is for text that is kept here, and never for an encrypted one', () => {
    const version = { source: 'blob', mime: 'text/plain', size: 10 };
    expect(isEditable({ name: 'a.md' }, version)).toBe(true);
    expect(isEditable({ name: 'a.ts' }, { ...version, mime: 'video/mp2t' })).toBe(true);
    expect(isEditable({ name: 'a.locked' }, version)).toBe(false);
    expect(isEditable({ name: 'a.txt.age' }, version)).toBe(false);
    expect(isEditable({ name: 'a.md' }, { ...version, mime: 'application/vnd.age' })).toBe(false);
    expect(isEditable({ name: 'a.pdf' }, { ...version, mime: 'application/pdf' })).toBe(false);
    expect(isEditable({ name: 'a.md' }, { ...version, source: 'source' })).toBe(false);
    expect(isEditable({ name: 'a.md' }, { ...version, size: 800_001 })).toBe(false);
    expect(isEditable({ name: 'a.md' }, null)).toBe(false);
  });
  it('knows sentences from code', () => {
    expect([isProse('Notes.md'), isProse('README'), isProse('data.json')]).toEqual([true, true, false]);
    expect([isMarkdown('a.MD', 'text/plain'), isMarkdown('a', 'text/markdown; charset=utf-8'), isMarkdown('a.txt', 'text/plain')]).toEqual([true, true, false]);
  });
});
