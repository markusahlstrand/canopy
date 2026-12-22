import { decodeEntities, parseXml, type XmlNode } from './xml.js';

export interface FeedItem {
  /** The feed's own id for it, else its address, else its title. */
  id: string; title: string; url: string | null; author: string | null;
  /** What the feed says of it, as plain text. */
  text: string;
  publishedAt: string | null; updatedAt: string | null;
}
export interface Feed { title: string; url: string | null; items: FeedItem[] }

const TEXT_MAX = 4000;
/** Markup read for one text. Some feeds carry whole articles; the start of one is enough. */
const TEXT_READ = 200_000;
const child = (n: XmlNode | undefined, ...names: string[]) => { for (const name of names) { const c = n?.children.find((x) => x.name === name); if (c) return c; } return undefined; };
const all = (n: XmlNode, name: string) => n.children.filter((c) => c.name === name);
const words = (n: XmlNode | undefined): string => (n ? n.text + n.children.map(words).join(' ') : '');
const line = (n: XmlNode | undefined) => plainText(words(n)).replace(/\s+/g, ' ').trim();

/** Markup, which feeds carry escaped, as the words it shows. */
export function plainText(html: string): string {
  return decodeEntities(html.slice(0, TEXT_READ)
    .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^<>]*>/gi, '\n')
    .replace(/<\/?[a-z!][^<>]*>/gi, ''))
    .replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function when(n: XmlNode | undefined): string | null {
  const at = Date.parse(words(n).trim());
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}
/** Only an address a person could open. A relative one is read against the feed's own. */
function address(raw: string | undefined, base: string): string | null {
  if (!raw?.trim()) return null;
  try { const url = new URL(raw.trim(), base); return /^https?:$/.test(url.protocol) && url.href.length <= 2000 ? url.href : null; } catch { return null; }
}
function linkOf(n: XmlNode, base: string): string | null {
  const links = all(n, 'link');
  const atom = links.find((l) => l.attrs.href && (l.attrs.rel ?? 'alternate') === 'alternate') ?? links.find((l) => l.attrs.href && l.attrs.rel !== 'self');
  return address(atom?.attrs.href, base) ?? address(links.map((l) => l.text).find((t) => t.trim()), base);
}

/** RSS 2, Atom or RSS 1 as one shape, or null when the text is none of them. */
export function parseFeed(source: string, base: string): Feed | null {
  const root = parseXml(source);
  const rss = child(root, 'rss'), rdf = child(root, 'rdf:rdf'), atom = child(root, 'feed');
  const channel = atom ?? child(rss ?? rdf, 'channel');
  if (!channel) return null;
  const rows = atom ? all(atom, 'entry') : rdf ? all(rdf, 'item') : all(channel, 'item');
  const items: FeedItem[] = [];
  for (const n of rows) {
    const url = linkOf(n, base), title = line(child(n, 'title'));
    const text = plainText(words(child(n, 'description', 'summary', 'content:encoded', 'content'))).slice(0, TEXT_MAX);
    const id = words(child(n, 'guid', 'id')).trim() || n.attrs['rdf:about'] || url || title;
    if (!id || (!title && !text)) continue;
    const author = child(n, 'dc:creator', 'author');
    items.push({
      id, url, text, title: title || text.replace(/\s+/g, ' ').slice(0, 120),
      author: line(child(author, 'name') ?? author) || null,
      publishedAt: when(child(n, 'pubdate', 'published', 'dc:date', 'issued', 'updated')),
      updatedAt: when(child(n, 'updated', 'modified')),
    });
  }
  return { title: line(child(channel, 'title')) || new URL(base).hostname, url: linkOf(channel, base), items };
}

/** The feeds a web page names, best first, for someone who gives a site's address and not its feed's. */
export function feedLinks(html: string, base: string): string[] {
  const found: string[] = [];
  for (const [tag] of html.slice(0, 500_000).matchAll(/<link\b[^>]*>/gi)) {
    const attr = (name: string) => { const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag); return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : ''; };
    if (!/\balternate\b/i.test(attr('rel')) || !/application\/(rss|atom)\+xml/i.test(attr('type'))) continue;
    const url = address(attr('href'), base);
    // A site's comments feed is rarely what is meant.
    if (url && !found.includes(url)) /comments?\b/i.test(attr('title') + ' ' + url) ? found.push(url) : found.unshift(url);
  }
  return found.sort((a, b) => Number(/comments?\b/i.test(a)) - Number(/comments?\b/i.test(b)));
}
