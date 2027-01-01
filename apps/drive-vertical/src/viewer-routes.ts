import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { knownLengthStream, ulid, type OpenedAttachmentStream } from '@substrat-run/kernel';
import { MAX_VIEWER_BYTES, pluginProvenance } from '@canopy/scope-drive/spec/model';
import type { z } from 'zod';
import { viewerFromAssistant } from './assistant-caller.js';
import { readBounded } from './upload-limit.js';

/** An install as the drive lists it: with its fingerprint, without its code. */
export interface InstalledRow {
  id: string;
  plugin_id: string;
  principal: string;
  updated_at: string;
  source_sha256: string;
  code_ref: string | null;
}
export interface ViewerSession {
  /** Whether an assistant is asking and not the person in the app (`calledByAssistant`). */
  assistant: boolean;
  invoke: <T>(operation: string, input?: unknown) => Promise<T>;
  /** The attachments of one install: a viewer's code is one of them. */
  store: (id: string, name: string, body: Uint8Array) => Promise<string>;
  stored: (id: string) => Promise<string[]>;
  open: (ref: string) => Promise<Pick<OpenedAttachmentStream, 'body'> | null>;
  discard: (ref: string) => Promise<unknown>;
  /** Where an import came from, when this server fetched it for this person just now. */
  verify: (token: unknown, manifest: unknown, source: string) => Promise<z.infer<typeof pluginProvenance> | null>;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Viewers of one's own. The code is an attachment of the install, so it lies in the bucket with the files and
 * never in the open, and is addressed by its SHA-256: an address always answers the same bytes.
 */
export function mountViewers<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<ViewerSession | null>) {
  const session = async (c: Context<E>) => {
    const found = await resolve(c);
    if (!found) throw new HTTPException(401, { message: 'unauthorized' });
    return found;
  };
  const rows = async (s: ViewerSession) => (await s.invoke<{ plugins: InstalledRow[] }>('drive/list-plugins', {})).plugins;
  /** What was stored on an install and is its code no more. Left behind it is only space, so a failure is no error. */
  const tidy = async (s: ViewerSession, id: string, keep?: string) => {
    for (const ref of await s.stored(id).catch(() => [])) if (ref !== keep) await s.discard(ref).catch(() => {});
  };

  // The generic operation accepts a provenance field for other hosts. This HTTP
  // boundary supplies source labels only after checking a signed import claim.
  app.put('/api/plugins', async (c) => {
    const s = await session(c);
    const sent = await c.req.json() as Record<string, unknown>;
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) throw new HTTPException(400, { message: 'Invalid plugin install.' });
    const body = s.assistant ? viewerFromAssistant(sent) : sent;
    const provenance = await s.verify(body.importToken, body.manifest, body.source as string);
    return c.json(await s.invoke('drive/save-plugin', { ...body, provenance: provenance ?? undefined }));
  });

  app.put('/api/viewers', async (c) => {
    const s = await session(c);
    // As JSON a character may take more than the byte it is in the file.
    const raw = await readBounded(c.req.raw, MAX_VIEWER_BYTES * 2, 'A viewer may be up to 5 MB.');
    let body: { manifest?: { id?: unknown }; source?: unknown; acceptCapabilities?: unknown; importToken?: unknown; provenance?: unknown; expectedRevision?: unknown };
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw)) as typeof body;
    } catch {
      throw new HTTPException(400, { message: 'This is not a viewer.' });
    }
    if (s.assistant && body) body = viewerFromAssistant(body);
    if (typeof body?.source !== 'string' || !body.source.trim() || typeof body.manifest?.id !== 'string') throw new HTTPException(400, { message: 'A viewer needs a manifest and its code.' });
    const code = new TextEncoder().encode(body.source);
    if (code.byteLength > MAX_VIEWER_BYTES) throw new HTTPException(413, { message: 'A viewer may be up to 5 MB.' });
    // What the browser says of itself may be a file or one that comes with Canopy. A site is named only when this server read it there.
    const said = pluginProvenance.safeParse(body.provenance);
    const provenance =
      (await s.verify(body.importToken, body.manifest, body.source)) ??
      (said.success && ['inline', 'zip', 'bundled'].includes(said.data.kind) ? said.data : undefined);
    const previous = (await rows(s)).find((row) => row.plugin_id === body.manifest!.id && row.principal !== 'space');
    const id = previous?.id ?? ulid();
    const sha256 = hex(await crypto.subtle.digest('SHA-256', code));
    const codeRef = await s.store(id, `${body.manifest.id.slice(0, 60)}.js`, code);
    try {
      const row = await s.invoke<InstalledRow>('drive/keep-viewer', {
        id, manifest: body.manifest, codeRef, sha256, acceptCapabilities: body.acceptCapabilities ?? [], provenance, expectedRevision: body.expectedRevision ?? null,
      });
      await tidy(s, id, codeRef);
      return c.json({ id: row.id, plugin_id: row.plugin_id, updated_at: row.updated_at, source_sha256: row.source_sha256 });
    } catch (error) {
      await s.discard(codeRef).catch(() => {});
      throw error;
    }
  });

  app.get('/api/plugins/:id/code/:sha256', async (c) => {
    const s = await session(c);
    const row = (await rows(s)).find((r) => r.id === c.req.param('id'));
    if (!row || row.source_sha256 !== c.req.param('sha256')) throw new HTTPException(404, { message: 'This viewer has changed or is gone.' });
    const headers = {
      // Never as a script of Canopy's own page: it is read as text and run in a frame of its own.
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
      'content-disposition': 'attachment',
      'cache-control': 'private, max-age=31536000, immutable',
    };
    if (!row.code_ref) {
      const { source } = await s.invoke<{ source: string }>('drive/plugin-source', { id: row.id, revision: row.updated_at });
      return new Response(source, { headers });
    }
    const opened = await s.open(row.code_ref);
    if (!opened) throw new HTTPException(404, { message: 'The code of this viewer is gone. Add it again.' });
    return new Response(knownLengthStream(opened.body) as ReadableStream<Uint8Array>, { headers });
  });

  app.delete('/api/plugins/:id', async (c) => {
    const s = await session(c);
    const answer = await s.invoke<{ id: string }>('drive/remove-plugin', { id: c.req.param('id') });
    await tidy(s, answer.id);
    return c.json(answer);
  });
}
