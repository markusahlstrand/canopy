/**
 * Module hooks for `startup-heap.mjs`: each `cloudflare:*` import is answered by a stub exporting the
 * names its importer asks for, so a worker bundle imports in plain Node.
 */
import { readFileSync } from 'node:fs';

const asked = new Map();
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The names a module imports from `spec`, read off its source: a stub must export exactly those. */
function namesImportedFrom(spec, parentURL) {
  const names = asked.get(spec) ?? new Set();
  if (parentURL?.startsWith('file:')) {
    const source = readFileSync(new URL(parentURL), 'utf8');
    for (const m of source.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*["']${escaped(spec)}["']`, 'g'))) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0].trim();
        if (name) names.add(name);
      }
    }
  }
  asked.set(spec, names);
}

export async function resolve(spec, context, next) {
  if (!spec.startsWith('cloudflare:')) return next(spec, context);
  namesImportedFrom(spec, context.parentURL);
  return { url: `stub:${spec}`, shortCircuit: true };
}

/** Classes that do nothing: module scope only ever subclasses them, it never constructs one. */
export async function load(url, context, next) {
  if (!url.startsWith('stub:')) return next(url, context);
  const source = [...(asked.get(url.slice(5)) ?? [])]
    .map((n) => (n === 'env' ? 'export const env = {};' : `export class ${n} { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`))
    .join('\n');
  return { format: 'module', source, shortCircuit: true };
}

