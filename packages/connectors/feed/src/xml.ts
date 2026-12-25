/**
 * Enough XML to read a feed, and no more. Feeds in the wild are often not well formed, so this never
 * refuses: what it cannot place it skips. It knows no DTD and expands no entity a document declares
 * itself, so a document cannot make it do more work than its own length.
 */
export interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', hellip: '\u2026', ndash: '\u2013', mdash: '\u2014',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb', copy: '\u00a9', euro: '\u20ac',
  aring: 'å', auml: 'ä', ouml: 'ö', uuml: 'ü', eacute: 'é', egrave: 'è', aacute: 'á', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç',
  Aring: 'Å', Auml: 'Ä', Ouml: 'Ö',
};
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (name[0] !== '#') return NAMED[name] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

/** Deeper than any feed goes; past it elements are read flat rather than nested. */
const MAX_DEPTH = 64;

export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  let at = 0;
  const top = () => stack[stack.length - 1]!;
  while (at < source.length) {
    const open = source.indexOf('<', at);
    if (open < 0) { top().text += decodeEntities(source.slice(at)); break; }
    if (open > at) top().text += decodeEntities(source.slice(at, open));
    if (source.startsWith('<![CDATA[', open)) {
      const end = source.indexOf(']]>', open);
      top().text += source.slice(open + 9, end < 0 ? undefined : end);
      at = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<!--', open)) { const end = source.indexOf('-->', open + 4); at = end < 0 ? source.length : end + 3; continue; }
    if (source[open + 1] === '!' || source[open + 1] === '?') {
      // A DOCTYPE may hold declarations in brackets; none of them are read.
      const bracket = source.indexOf('[', open), close = source.indexOf('>', open);
      const end = source[open + 1] === '!' && bracket >= 0 && bracket < close ? source.indexOf(']>', bracket) + 1 : close;
      at = end <= 0 ? source.length : end + 1;
      continue;
    }
    const end = tagEnd(source, open + 1);
    if (end < 0) break;
    const tag = source.slice(open + 1, end);
    at = end + 1;
    if (tag[0] === '/') {
      const name = tag.slice(1).trim().toLowerCase();
      // Closes the nearest one of that name; a stray end tag closes nothing.
      for (let i = stack.length - 1; i > 0; i--) if (stack[i]!.name === name) { stack.length = i; break; }
      continue;
    }
    const name = /^[^\s/>]+/.exec(tag)?.[0].toLowerCase();
    if (!name) continue;
    const node: XmlNode = { name, attrs: attributes(tag.slice(name.length)), children: [], text: '' };
    top().children.push(node);
    if (!tag.endsWith('/') && stack.length < MAX_DEPTH) stack.push(node);
  }
  return root;
}

/** The `>` that ends a tag: not one inside a quoted attribute. */
function tagEnd(source: string, from: number): number {
  let quote = '';
  for (let i = from; i < source.length; i++) {
    const c = source[i]!;
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i;
  }
  return -1;
}
/** The attributes of one tag of HTML, `<img src=…>`, where a value may stand without quotes. */
export function tagAttributes(tag: string): Record<string, string> {
  const rest = tag.replace(/^<[^\s/>]+/, '').replace(/>$/, '');
  return attributes(rest.replace(/([^\s=/"']+)\s*=\s*(?:"[^"]*"|'[^']*'|([^\s"'=<>`]+))/g, (whole, name: string, bare?: string) => (bare === undefined ? whole : `${name}="${bare}"`)));
}
function attributes(rest: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of rest.matchAll(/([^\s=/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? '');
  return attrs;
}
