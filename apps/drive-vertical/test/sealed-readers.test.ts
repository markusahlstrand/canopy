/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * What the drive's own operations give out is tested one by one in `packages/scope-drive`
 * (`test/restricted.test.ts`). This is the other half: every place in the worker that asks for a file's
 * text or opens its bytes. A new one fails here until it is written down with how it leaves an encrypted
 * file alone, or why it may hand it on as it is.
 */
describe('every place that reads contents', () => {
  const src = new URL('../src/', import.meta.url).pathname;
  const READS = /drive\/file-text\b|drive\/file-text-excerpt|\.open\(|\.openStream\(/;
  const KNOWN: Record<string, string> = {
    'assistant.ts': 'Ask Canopy: answers that it is encrypted',
    'assistant-text.ts': 'the assistant’s read and save of text: refused',
    'automation.ts': 'a question is answered at once; a copy passes the bytes on as they are, and typed',
    'document-ai.ts': 'labels and descriptions: skipped',
    'entity-extraction.ts': 'people and companies: skipped',
    'sorting.ts': 'categories: left alone',
    'sealed-bytes.ts': 'the check itself',
    'viewer-routes.ts': 'the code of an installed viewer, no file of the drive',
    'webdav.ts': 'a download, as it is',
    'worker.ts': 'the wiring of the ones here, and downloads as they are',
  };
  const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const code = (file: string) => readFileSync(src + file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  it('is known', () => {
    expect(sources.filter((f) => READS.test(code(f))).sort()).toEqual(Object.keys(KNOWN).sort());
  });
  it('asks whether it is encrypted, where the text goes to a model', () => {
    for (const file of sources.filter((f) => /drive\/file-text/.test(code(f)))) expect(code(file), file).toContain('isSealed(');
  });
  it('and every upload the worker makes of a file is typed by its bytes', () => {
    const uploads = code('worker.ts').split('\n').filter((line) => /\.upload\(\{/.test(line));
    // The one left is a viewer's own code.
    expect(uploads.filter((line) => !line.includes('typedUploads('))).toEqual([expect.stringContaining('store: async (id, name, body)')]);
    expect(uploads.length).toBeGreaterThan(4);
  });
});
