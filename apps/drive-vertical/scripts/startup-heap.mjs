#!/usr/bin/env node
/**
 * The heap the drive worker's module scope leaves allocated, held to a budget.
 *
 * `substrat push` measures this on the platform and warns past 60 MB ("this app's code holds N MB of
 * JavaScript heap once it is loaded ... Cloudflare may refuse it because starting takes too much
 * processor time (error 10021)"). That warning arrives after the push, on a deploy that is already
 * running, and the deploy that crosses the limit is refused outright. This runs the same measurement
 * locally and in CI, so the PR that adds the weight is the one that sees it.
 *
 * How the platform measures (and so how this does): the worker is bundled the way a push bundles it
 * (`wrangler deploy --dry-run`, the config `wrangler.jsonc` mirrors), then imported ONCE in a fresh
 * Node process with an empty environment, each `cloudflare:*` import answered by a stub. What it
 * reports is `heapUsed` after a forced collection, minus `heapUsed` before the import. That is steady
 * across runs and machines (the median of three runs below, which agree to 0.1 MB here); the processor
 * time Cloudflare actually limits is not.
 *
 * What drives the number, measured on 2026-12-21 at 62 MB (see the PR that added this):
 *   - the source text itself: V8 keeps the bundle's source on the heap, so every byte bundled costs
 *     about a byte, and every function costs its metadata on top (about 39 MB of the 62 was allocated
 *     before the first statement of the bundle ran);
 *   - module scope that BUILDS something: zod schemas (about 1-2.5 KB each), tables, regexes;
 *   - a library whose own import builds tables (`fflate` cost 4.4 MB the moment it was imported).
 * Code that is only needed on a rare path belongs behind `await import(...)`: the bundler keeps it in
 * the file but does not run it until the path is taken, which takes it off this number.
 *
 *   pnpm lint:startup-heap                 build the worker, measure it, fail over the budget
 *   pnpm lint:startup-heap --bundle f.js   judge a bundle already built
 *   pnpm lint:startup-heap --report        also print what each package's module scope added
 *
 * Needs the workspace packages built (`pnpm -r build`): the bundle reads their `dist`.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * What the module scope may leave on the heap, in MB.
 *
 * The platform warns above 60 and Cloudflare may refuse the upload there. This sits just under it, so
 * the check fails while the deploy would still have gone through. It is a ceiling to LOWER, never to
 * raise to make a PR pass: if a change adds weight, take it off the module scope (a dynamic import,
 * a schema built on first use) or say in the PR why this one is worth it and by how much.
 */
export const BUDGET_MB = 59;

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, '..');
const RUNS = 3;

// ── the child: one import, one number ────────────────────────────────────────────────────────────

/** Written to descriptor 3 so nothing the bundle prints can be mistaken for the answer. */
async function child(bundle, withReport) {
  // Everything needed afterwards is taken BEFORE the import: a bundle built with `nodejs_compat` may
  // install its own `process` on the global.
  register('./startup-heap-hooks.mjs', import.meta.url);
  const gc = globalThis.gc;
  const memory = process.memoryUsage.bind(process);
  const exit = process.exit.bind(process);
  const write = (text) => writeFileSync(3, text);
  // `report`: a collection at every module boundary the bundler marks with a `// path` comment, so the
  // growth between two markers is what that module's scope built. Slow (a collection per module).
  if (withReport) {
    const at = [];
    globalThis.__startupMark = (name) => { gc(); at.push([name, memory().heapUsed]); };
    const marked = join(dirname(bundle), `marked-${process.pid}.mjs`);
    // In a function of its own so the copies of the source are garbage before the import.
    (() => {
      const source = readFileSync(bundle, 'utf8').replace(
        /^\/\/ (\.\.\/\S+\.[cm]?[jt]sx?)$/gm,
        (_, name) => `globalThis.__startupMark(${JSON.stringify(name)});\n// ${name}`,
      ) + '\nglobalThis.__startupMark("(end)");\n';
      writeFileSync(marked, source);
    })();
    try {
      await import(pathToFileURL(marked).href);
    } finally {
      rmSync(marked, { force: true });
    }
    const byPackage = new Map();
    // The last entry is the end marker, inside the bundle: a collection after the import has returned
    // would also free what the loader held, which is not the module scope's to give back.
    at.slice(0, -1).forEach(([name, used], i) => {
      const next = at[i + 1][1];
      const key = packageOf(name);
      byPackage.set(key, (byPackage.get(key) ?? 0) + (next - used));
    });
    write(JSON.stringify({ byPackage: [...byPackage] }));
  } else {
    gc();
    const before = memory().heapUsed;
    await import(pathToFileURL(bundle).href);
    gc();
    write(String((memory().heapUsed - before) / 1_048_576));
  }
  // The bundle may have left a timer running.
  exit(0);
}

function packageOf(name) {
  const m = name.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
  return m ? m[1] : name.replace(/^(\.\.\/)+/, '').split('/').slice(0, 3).join('/');
}

// ── the parent ───────────────────────────────────────────────────────────────────────────────────

/** One measurement in a process of its own, so none inherits another's heap. */
function measure(bundle, { report = false, timeoutMs = 60_000 } = {}) {
  return new Promise((resolveHeap, reject) => {
    let answer = '';
    let stderr = '';
    const proc = spawn(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child', resolve(bundle), ...(report ? ['--report'] : [])], {
      cwd: tmpdir(),
      env: process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (answer) return resolveHeap(report ? JSON.parse(answer) : Number(answer));
      reject(new Error(`the bundle did not import (${signal ?? `exit ${code}`})${stderr ? `: ${stderr.trim()}` : ''}`));
    });
    proc.stdio[3].on('data', (chunk) => { answer += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  });
}

/** The bundle `wrangler deploy` (and so `substrat push`) would upload for this vertical. */
function build(out) {
  // The assets directory is uploaded beside the worker, never into it, but wrangler wants it to exist.
  mkdirSync(join(APP, 'app', 'dist'), { recursive: true });
  const wrangler = join(APP, 'node_modules', '.bin', 'wrangler');
  execFileSync(wrangler, ['deploy', '-c', 'wrangler.jsonc', '--dry-run', '--outdir', out], { cwd: APP, stdio: ['ignore', 'pipe', 'inherit'] });
  const js = readdirSync(out).filter((f) => f.endsWith('.js'));
  if (js.length !== 1) throw new Error(`expected one bundle in ${out}, found ${js.join(', ') || 'none'}`);
  return join(out, js[0]);
}

async function medianHeapMB(bundle) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await measure(bundle));
  return runs.sort((a, b) => a - b)[Math.floor(runs.length / 2)];
}

const ADVICE =
  'Cloudflare refuses a Worker whose startup takes too much CPU (error 10021), and what the module scope\n' +
  'allocates is most of what it does. Put what only a rare path needs behind `await import(...)` (the way\n' +
  '@canopy/plugin-sources loads fflate), build a large schema or table on first use instead of at import, or\n' +
  'find what bundled a second copy of a library. `pnpm lint:startup-heap --report` shows what each package\n' +
  "adds; `grep '^// .*node_modules' <bundle>.js` lists the bundled modules.";

async function main() {
  const argv = process.argv.slice(2);
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const budget = Number(at('--budget') ?? BUDGET_MB);

  let scratch;
  let bundle = at('--bundle');
  try {
    if (bundle) {
      if (!existsSync(bundle)) throw new Error(`no bundle at ${bundle}`);
    } else {
      scratch = mkdtempSync(join(tmpdir(), 'drive-startup-heap-'));
      bundle = build(scratch);
    }
    const mb = await medianHeapMB(bundle);
    console.log(`startup-heap: module scope leaves ${mb.toFixed(1)} MB on the heap (budget ${budget} MB, platform warns over 60)`);
    if (argv.includes('--report')) {
      const r = await measure(bundle, { report: true, timeoutMs: 300_000 });
      // Growth between two collections, from the first marker on. Approximate: the loader frees its own
      // copy of the source somewhere during the import, and that lands in one package's number as a
      // drop. Read it for the order of magnitude; the pass/fail number above does not depend on it.
      console.log('\nwhat each package\'s module scope built (MB, approximate):');
      for (const [name, bytes] of r.byPackage.sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${(bytes / 1_048_576).toFixed(2).padStart(6)}  ${name}`);
    }
    if (mb > budget) {
      console.error(`\nstartup-heap: over budget: ${mb.toFixed(1)} MB > ${budget} MB\n\n${ADVICE}`);
      process.exitCode = 1;
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--child')) await child(process.argv[process.argv.indexOf('--child') + 1], process.argv.includes('--report'));
  else await main().catch((e) => { console.error(`startup-heap: ${e.message}`); process.exitCode = 1; });
}
