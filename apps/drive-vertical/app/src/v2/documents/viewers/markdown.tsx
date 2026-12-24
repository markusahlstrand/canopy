import { useLayoutEffect, useRef, useState } from 'react';
import { Segments } from '../segments';
import { PlainText } from './basic';
import { markIn, showMark } from './mark';
import { frontMatter, quoteWords, renderMarkdown } from './render-markdown';
import { WithText } from './use-text';
import type { ViewerProps } from './types';
import './markdown.css';

const WAYS = ['Formatted', 'Source'] as const;

export function Formatted({ text, mark }: { text: string; mark?: string }) {
  const page = useRef<HTMLDivElement>(null);
  const [settings, body] = frontMatter(text);
  useLayoutEffect(() => {
    const content = renderMarkdown(body);
    const found = markIn(content, mark) ?? markIn(content, quoteWords(mark));
    page.current!.replaceChildren(content);
    showMark(found);
  }, [body, mark]);
  return (
    <>
      {settings && <pre className="settings">{settings}</pre>}
      <div className="markdown" ref={page} />
    </>
  );
}

export default function MarkdownViewer(props: ViewerProps) {
  const [way, pick] = useState<(typeof WAYS)[number]>('Formatted');
  return (
    <WithText {...props}>
      {(text) => (
        <div className="markdown-view">
          <Segments of={WAYS} on={way} onPick={pick} label="Show as" />
          {way === 'Formatted' ? <Formatted text={text} mark={props.mark} /> : <PlainText text={text} mark={props.mark} />}
        </div>
      )}
    </WithText>
  );
}
