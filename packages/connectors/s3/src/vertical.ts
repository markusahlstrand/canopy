import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { S3_CONNECTOR } from './declaration.js';
import { probeS3Secret } from './connection.js';
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { bindS3Context, checkS3FoldersContext, syncS3Context, S3_FILES_EVENT, S3_ITEMS_EVENT, type S3FolderCheck, type S3SyncConfig } from './files.js';
import { dispatchS3Context } from './items.js';
import { S3_CONDITIONAL_CREATE, S3_UPLOAD_KEY_FIELDS, S3_UPLOAD_LIMITS, sampleS3Item, signS3ReadLink } from './presign.js';

/** A vertical-owned provider; the platform distinguishes it from first-party connector slugs. */
export const S3_VERTICAL_PROVIDER = S3_CONNECTOR.provider;

/**
 * Hosted definition: credentials, fetch and scope authority come only from the platform.
 * `journalOperation` is the vertical's durable key/value operation: a move records the ids it
 * carries over there, because call-state is committed only when a call succeeds and a move that
 * copied half its objects must not lose them.
 */
export function s3ConnectorDefinition(config: S3SyncConfig): ConnectorDefinition {
  return {
    label: 'S3 bucket',
    description: 'Files in an S3-compatible bucket: AWS S3, Cloudflare R2, a Synology NAS, MinIO, Wasabi, Backblaze B2.',
    monogram: 'S3',
    fields: [
      // D-98: a call for this connection may reach the host typed here, over https on its own port. AWS has
      // one too, so the field is never blank.
      { key: 'endpoint', label: 'Endpoint', secret: false, placeholder: 'https://files.example.com, or https://s3.eu-west-1.amazonaws.com', reaches: true },
      { key: 'bucket', label: 'Bucket', secret: false },
      { key: 'accessKeyId', label: 'Access key ID', secret: false },
      // D-81: SigV4 signs with this key locally; the key itself is never sent anywhere.
      { key: 'secretAccessKey', label: 'Secret access key', secret: true, sentTo: { hosts: [] } },
      { key: 'region', label: 'Region', secret: false, placeholder: 'us-east-1 (auto for R2)', optional: true },
      // substrat#4315: the key the platform signs browser uploads with. Never handed to this code, so the
      // sync and the writes above keep their own key; optional, so a connection made before still works.
      { key: S3_UPLOAD_KEY_FIELDS.accessKeyId, label: 'Upload access key ID (for uploads from the browser)', secret: true, optional: true, sentTo: { hosts: [] }, injectAs: { as: 'sigv4' } },
      { key: S3_UPLOAD_KEY_FIELDS.secretAccessKey, label: 'Upload secret access key', secret: true, optional: true, sentTo: { hosts: [] }, injectAs: { as: 'sigv4' } },
    ],
    // Attachments use the drive's ordinary write permission; landing itself is granted by the binding.
    grants: ['drive:write'],
    events: [S3_FILES_EVENT, S3_ITEMS_EVENT],
    probeCandidate: (secret, io) => probeS3Secret(secret, io.fetch, config),
    probe: (ctx) => probeS3Secret(ctx.secret, ctx.fetch, config),
    bind: (ctx, options) => bindS3Context({ ...ctx, scope: { ...ctx.scope, options } }, config),
    sweep: async (ctx) => {
      const result = await syncS3Context(ctx, config);
      return { landed: result.changes, more: !result.complete };
    },
    // Answers `{ more }` when the request has to be delivered again: the app's wrapper reads it.
    dispatch: (ctx, event) => dispatchS3Context(ctx, event, config) as Promise<unknown> as Promise<void>,
    // Read links are signed here, with the connection's own key, path-style: the endpoint is always typed.
    // `signing` names the upload key, which the platform alone signs with (see `presign.ts`).
    presign: {
      scheme: 's3-sigv4',
      urlStyle: 'path',
      signing: { ...S3_UPLOAD_KEY_FIELDS, region: 'region' },
      sign: (ctx, request) => signS3ReadLink(ctx.secret, request, config.now),
      sample: (ctx) => sampleS3Item(ctx.secret, ctx.scope.options, ctx.fetch, config),
    },
    // No code: the platform makes every upload call and signs every part link itself.
    upload: { limits: S3_UPLOAD_LIMITS, conditionalCreate: S3_CONDITIONAL_CREATE },
  };
}

/**
 * The folder-check capability, for a vertical that checks a folder when someone opens it: each
 * path's own keys are listed one level deep and adds, edits and removals land, in one call.
 */
export function s3FolderChecks(config: S3SyncConfig): (ctx: ScopedConnectionContext, paths: string[]) => Promise<S3FolderCheck[]> {
  return (ctx, paths) => checkS3FoldersContext(ctx, paths, config);
}
