import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { S3_CONNECTOR } from './declaration.js';
import { probeS3Secret } from './connection.js';
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { bindS3Context, checkS3CopiesContext, checkS3FoldersContext, syncS3Context, S3_FILES_EVENT, S3_ITEMS_EVENT, type S3CopyAnswer, type S3CopyCheck, type S3FolderCheck, type S3SyncConfig } from './files.js';
import { dispatchS3Context } from './items.js';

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
      { key: 'bucket', label: 'Bucket', secret: false },
      { key: 'accessKeyId', label: 'Access key ID', secret: false },
      // D-81: SigV4 signs with this key locally; the key itself is never sent anywhere.
      { key: 'secretAccessKey', label: 'Secret access key', secret: true, sentTo: { hosts: [] } },
      { key: 'region', label: 'Region', secret: false, placeholder: 'us-east-1 (auto for R2)', optional: true },
      { key: 'endpoint', label: 'Endpoint', secret: false, placeholder: 'Blank for AWS; https://nas.example.com:8443 for a NAS', optional: true },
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
  };
}

/**
 * The folder-check capability, for a vertical that checks a folder when someone opens it: each
 * path's own keys are listed one level deep and adds, edits and removals land, in one call.
 */
export function s3FolderChecks(config: S3SyncConfig): (ctx: ScopedConnectionContext, paths: string[]) => Promise<S3FolderCheck[]> {
  return (ctx, paths) => checkS3FoldersContext(ctx, paths, config);
}

/** The copy-check capability, for a vertical that lets go of copies the bucket holds: each object is read back and compared. */
export function s3CopyChecks(config: S3SyncConfig): (ctx: ScopedConnectionContext, copies: readonly S3CopyCheck[]) => Promise<S3CopyAnswer[]> {
  return (ctx, copies) => checkS3CopiesContext(ctx, copies, config);
}
