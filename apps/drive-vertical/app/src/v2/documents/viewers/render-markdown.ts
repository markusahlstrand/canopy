import DOMPurify from 'dompurify';
import { Marked } from 'marked';

const marked = new Marked({ gfm: true, async: false });

/** What a document may be made of. Nothing that runs, loads, styles the page around it or takes input. */
const TAGS = 'h1 h2 h3 h4 h5 h6 p br hr blockquote pre code ul ol li em strong del s sub sup kbd a table thead tbody tr th td input details summary dl dt dd'.split(' ');
const ATTRIBUTES = ['href', 'title', 'align', 'start', 'type', 'checked', 'disabled', 'open'];
const OUTSIDE = /^(https?:|mailto:|tel:)/i;

/** The settings some notes begin with, between lines of `---`, and the text after them. */
export function frontMatter(text: string): [string, string] {
  const found = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return found ? [found[1]!, text.slice(found[0].length)] : ['', text];
}

/**
 * Markdown as elements that are safe to put in the page. The file may be anybody's, so what comes out is a list of
 * plain elements, pictures are named and not loaded (loading one tells its server who is reading), and only a link
 * that leads out of the document is one.
 */
export function renderMarkdown(text: string): DocumentFragment {
  const page = DOMPurify.sanitize(marked.parse(text) as string, {
    ALLOWED_TAGS: [...TAGS, 'img'],
    ALLOWED_ATTR: [...ATTRIBUTES, 'alt', 'src'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  })!;
  // DOMPurify answers with nodes of a document of its own, in which nothing has been loaded.
  for (const image of page.querySelectorAll('img')) {
    const named = page.ownerDocument.createElement('span');
    named.className = 'picture';
    named.textContent = image.alt || 'Picture';
    const src = image.getAttribute('src') ?? '';
    if (/^https?:/i.test(src) && !image.closest('a')) {
      const link = page.ownerDocument.createElement('a');
      link.href = src;
      link.append(named.textContent);
      named.replaceChildren(link);
    }
    image.replaceWith(named);
  }
  for (const link of page.querySelectorAll('a')) {
    if (!OUTSIDE.test(link.getAttribute('href') ?? '')) link.removeAttribute('href');
    else {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  }
  for (const input of page.querySelectorAll('input')) {
    if (input.type === 'checkbox') input.disabled = true;
    else input.remove();
  }
  // A wide table scrolls in a box of its own.
  for (const table of page.querySelectorAll('table')) {
    const box = page.ownerDocument.createElement('div');
    box.className = 'wide';
    table.replaceWith(box);
    box.append(table);
  }
  return document.importNode(page, true) as DocumentFragment;
}

/** The words of a quote taken from the source, without the signs that say how they look. */
export const quoteWords = (quote?: string) => (quote ? (renderMarkdown(quote).textContent ?? '').trim() : undefined);
