// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { quoteTries } from '../quote';
import { markIn } from './mark';
import { frontMatter, quoteWords, renderMarkdown } from './render-markdown';
import { viewerFor } from './index';

const page = (html: string) => {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
};
const html = (markdown: string) => {
  const root = document.createElement('div');
  root.append(renderMarkdown(markdown));
  return root;
};

describe('which viewer shows a file', () => {
  it.each([
    ['Lease.pdf', 'application/pdf', 'pdf'],
    ['Lease.PDF', 'application/octet-stream', 'pdf'],
    ['letter', 'application/pdf; charset=binary', 'pdf'],
    ['Notes.md', 'text/plain', 'markdown'],
    ['Notes.md', 'application/octet-stream', 'markdown'],
    ['Rows.csv', 'text/csv; charset=utf-8', 'csv'],
    ['Photo.jpg', 'image/jpeg', 'image'],
    ['main.ts', 'video/mp2t', 'text'],
    ['Clip.mp4', 'video/mp4', 'video'],
    ['Clip.MP4', 'application/octet-stream', 'video'],
    ['Clip.m4v', 'application/octet-stream', 'video'],
    ['Clip.webm', '', 'video'],
    ['Clip.mov', 'application/octet-stream', 'video'],
    ['Clip.mp4', 'text/plain', 'video'],
    ['Clip.mov', 'image/jpeg', 'video'],
    ['Film.mkv', 'video/x-matroska', 'video'],
    ['Voice.webm', 'audio/webm', 'audio'],
    ['main.ts', 'application/octet-stream', 'text'],
    ['Song.mp3', 'audio/mpeg', 'audio'],
    ['data.json', 'application/json', 'text'],
    ['md', 'application/octet-stream', undefined],
    ['Diary.locked', 'text/plain', undefined],
    ['Notes.txt.age', 'text/plain', undefined],
    ['Lease.pdf', 'application/vnd.age', undefined],
    ['Letter.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', undefined],
  ])('%s as %s', (name, mime, id) => expect(viewerFor({ name, mime })?.id).toBe(id));
});

describe('marking a quote in what is shown', () => {
  it('goes over as many elements as it takes, and leaves the text as it was', () => {
    const root = page('<p>The rent is <strong>140 euro</strong> a\nmonth.</p>');
    const first = markIn(root, 'RENT is 140 euro a month');
    expect(first?.textContent).toBe('rent is ');
    expect([...root.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['rent is ', '140 euro', ' a\nmonth']);
    expect(root.textContent).toBe('The rent is 140 euro a\nmonth.');
    expect(root.querySelector('strong > mark')).not.toBeNull();
  });
  it('marks nothing where the quote is not', () => {
    const root = page('<p>Nothing here</p>');
    expect(markIn(root, 'something else')).toBeNull();
    expect(markIn(root, undefined)).toBeNull();
    expect(root.innerHTML).toBe('<p>Nothing here</p>');
  });
  it('tries a long quote by its beginning and its end too', () => {
    expect(quoteTries('Office at  7 Tree Walk')).toEqual(['Office at 7 Tree Walk']);
    expect(quoteTries('one two three four five six seven eight nine')).toEqual([
      'one two three four five six seven eight nine',
      'one two three four five six',
      'four five six seven eight nine',
    ]);
  });
});

describe('Markdown', () => {
  it('lets nothing through that runs, loads, styles or asks', () => {
    const root = html(
      '<script>x()</script><iframe src="https://a.example"></iframe><p onclick="x()" style="position:fixed" id="page" class="page">text</p>' +
        '<form><input name="password"><button>Go</button></form><svg><use href="#x"/></svg><style>*{display:none}</style>\n\n' +
        '![plan](https://a.example/p.png) [in](javascript:x()) [data](data:text/html,x) [near](other.md) [top](#top) [out](https://a.example "A title")',
    );
    expect(root.querySelector('script, iframe, form, button, input, svg, style, img')).toBeNull();
    expect(root.querySelector('[onclick], [style], [id], [name], [src]')).toBeNull();
    expect([...root.querySelectorAll('[class]')].map((e) => e.className)).toEqual(['picture']);
    expect([...root.querySelectorAll('a[href]')].map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')])).toEqual([
      ['plan', 'https://a.example/p.png', 'noopener noreferrer'],
      ['out', 'https://a.example', 'noopener noreferrer'],
    ]);
  });
  it('keeps a list of things to do as one that cannot be ticked here', () => {
    const boxes = [...html('- [x] one\n- [ ] two').querySelectorAll('input')];
    expect(boxes.map((b) => [b.type, b.checked, b.disabled])).toEqual([['checkbox', true, true], ['checkbox', false, true]]);
  });
  it('sets aside the settings a note begins with, and only those', () => {
    expect(frontMatter('---\ntitle: A\n---\n# B')).toEqual(['title: A', '# B']);
    expect(frontMatter('A\n\n---\n\nB\n---\n')).toEqual(['', 'A\n\n---\n\nB\n---\n']);
  });
  it('reads the words of a quote without their signs', () => {
    expect(quoteWords('rent is **140 euro** a [month](x.md)')).toBe('rent is 140 euro a month');
    expect(quoteWords(undefined)).toBeUndefined();
  });
});
