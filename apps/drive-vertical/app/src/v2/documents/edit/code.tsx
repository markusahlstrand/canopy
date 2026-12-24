import { useEffect, useRef, type RefObject } from 'react';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers, tooltips } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { classHighlighter } from '@lezer/highlight';

/** Written as sentences: the browser helps with spelling, and lines are not numbered. */
export const isProse = (name: string) => /\.(md|markdown|mdx|txt|text)$/i.test(name) || !name.includes('.');
export const isMarkdown = (name: string, mime: string) => /\.(md|markdown|mdx)$/i.test(name) || mime.startsWith('text/markdown');

/**
 * Line ends are kept as the file has them. Where they are of two kinds, an odd one stays a character in its line,
 * so that saving changes nothing a person did not.
 */
export const lineEnd = (text: string) => (/\r\n/.test(text) && !/(^|[^\r])\n/.test(text) ? '\r\n' : '\n');

export function CodeEditor({ name, mime, start, label, onChange, onSave, view }: { name: string; mime: string; /** Read once. */ start: string; label: string; onChange: (text: () => string) => void; onSave: () => void; view: RefObject<EditorView | null> }) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef({ onChange, onSave });
  latest.current = { onChange, onSave };
  useEffect(() => {
    const language = new Compartment();
    const prose = isProse(name);
    const known = isMarkdown(name, mime) ? undefined : LanguageDescription.matchFilename(languages, name);
    const extensions: Extension[] = [
      EditorState.lineSeparator.of(lineEnd(start)),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      search({ top: true }),
      highlightSelectionMatches(),
      syntaxHighlighting(classHighlighter),
      tooltips({ position: 'absolute' }),
      language.of(isMarkdown(name, mime) ? markdown({ base: markdownLanguage, codeLanguages: languages }) : []),
      prose ? [] : [lineNumbers(), highlightActiveLine(), bracketMatching(), indentOnInput()],
      EditorView.contentAttributes.of({
        'aria-label': label,
        'aria-describedby': 'edit-keys',
        ...(prose ? { spellcheck: 'true', autocorrect: 'on', autocapitalize: 'sentences' } : {}),
      }),
      keymap.of([
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => {
            latest.current.onSave();
            return true;
          },
        },
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      // Escape belongs to the text here: it closes the search, and lets Tab leave. It does not close the document.
      EditorView.domEventHandlers({ keydown: (e) => void (e.key === 'Escape' && e.stopPropagation()) }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(() => update.state.sliceDoc());
      }),
    ];
    // The page is slotted into the app shell, which would be taken for the root: styles and selection are the document's.
    const editor = new EditorView({ state: EditorState.create({ doc: start, extensions }), parent: host.current!, root: document });
    view.current = editor;
    editor.focus();
    let live = true;
    // Colours come when they are here; without them it is still text.
    void known?.load().then(
      (support) => live && editor.dispatch({ effects: language.reconfigure(support) }),
      () => {},
    );
    return () => {
      live = false;
      view.current = null;
      editor.destroy();
    };
  }, []);
  return (
    <>
      <div className="code-editor" data-prose={isProse(name) || undefined} ref={host} />
      <p id="edit-keys" className="wa-visually-hidden">
        Press Escape, then Tab, to leave the text.
      </p>
    </>
  );
}
