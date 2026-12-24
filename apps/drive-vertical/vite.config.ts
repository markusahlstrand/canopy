/**
 * The vertical's front end build.
 *
 * `root: 'app'` keeps the SPA's sources in one directory beside the worker's,
 * while the package stays ONE npm package. That is deliberate: the substrat demos
 * make `app/` a nested workspace member and build it with
 * `npm --prefix app install`, which in this repo would install a second, detached
 * node_modules and break the `@canopy/ui` workspace link — the components would
 * resolve to nothing. One package, one install, links intact.
 *
 * The output lands in `app/dist`, which is what `substrat.runtimeNeeds.assets`
 * points at: `substrat push` runs the build, hashes the output and uploads it to
 * the runtime's asset store.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * What pdf.js fetches by itself while it reads a file: its worker, fonts for a PDF that has none of its own, and the
 * decoders a scan needs. The version is in the address, so a page from before a deploy never gets another's.
 */
function pdfFiles(): Plugin {
  const from = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const { version } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')) as { version: string };
  // `.js`, since a module worker is refused unless it is served as JavaScript.
  const files = new Map([[`pdfjs/${version}/pdf.worker.min.js`, join(from, 'legacy/build/pdf.worker.min.mjs')]]);
  for (const folder of ['cmaps', 'standard_fonts', 'wasm', 'iccs'])
    for (const name of readdirSync(join(from, folder)))
      // Scripts in a PDF are never run, so their engine stays behind.
      if (!/quickjs/i.test(name)) files.set(`pdfjs/${version}/${folder}/${name}`, join(from, folder, name));
  return {
    name: 'canopy-pdf-files',
    generateBundle() {
      for (const [fileName, path] of files) this.emitFile({ type: 'asset', fileName, source: readFileSync(path) });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = files.get((request.url ?? '').split('?')[0]!.slice(1));
        if (!path) return next();
        response.setHeader('content-type', path.endsWith('js') ? 'text/javascript' : 'application/octet-stream');
        response.end(readFileSync(path));
      });
    },
  };
}

export default defineConfig({
  root: 'app',
  plugins: [react(), tailwindcss(), pdfFiles()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5769,
    strictPort: true,
    // `wrangler dev --var ALLOW_DEV_NODE:true` serves the worker on 8787; without
    // this the dev SPA calls its own origin and gets Vite's index.html back for
    // every API request.
    // Keep the browser's Host so OIDC callbacks return to the UI origin.
    proxy: {
      '/api': { target: 'http://localhost:8787', changeOrigin: false },
      '/dav': { target: 'http://localhost:8787', changeOrigin: false },
    },
  },
});
