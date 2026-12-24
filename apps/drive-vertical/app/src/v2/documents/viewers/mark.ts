import { findQuote } from '../quote';

/** Scrolls only the box the text is in, never the page behind it. */
export function showMark(mark: HTMLElement | null) {
  const box = mark?.closest<HTMLElement>('.doc-body') ?? mark?.closest<HTMLElement>('pre, .markdown');
  if (mark && box) box.scrollTop += mark.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
}

/**
 * Marks the first place `quote` occurs in the text of `root`, over as many elements as it takes: a quote may
 * begin in a heading's bold and end in plain text. Answers the first piece, or null when it is not there.
 */
export function markIn(root: Node, quote?: string): HTMLElement | null {
  const nodes: Text[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) nodes.push(walk.currentNode as Text);
  const found = findQuote(nodes.map((n) => n.data).join(''), quote);
  if (!found) return null;
  let first: HTMLElement | null = null;
  let at = 0;
  for (const node of nodes) {
    const start = Math.max(found[0] - at, 0);
    const end = Math.min(found[1] - at, node.data.length);
    at += node.data.length;
    // The line breaks between blocks are text too, and need no mark.
    if (start >= end || !node.data.slice(start, end).trim()) continue;
    const piece = start ? node.splitText(start) : node;
    if (end - start < piece.data.length) piece.splitText(end - start);
    const mark = document.createElement('mark');
    piece.replaceWith(mark);
    mark.append(piece);
    first ??= mark;
  }
  return first;
}
