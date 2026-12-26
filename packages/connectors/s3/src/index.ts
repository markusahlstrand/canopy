/**
 * An S3-compatible bucket as a Substrat file source: the dependency-free client (`./client`, SigV4
 * over Web Crypto), the credential and its probe, and the binding, sync and write dispatch a vertical
 * registers through `defineConnectors`.
 */
export * from './sigv4.js';
export * from './client.js';
export * from './connection.js';
export {
  backedUp, bindS3Context, checkS3FoldersContext, FOLDER_DOWNLOADS_PER_CALL, FOLDER_PAGES_PER_CHECK, FOLDER_VERIFY_PER_CHECK, MAX_BACKUP_FOLDERS, MAX_REFUSED,
  normalizeBackup, normalizePrefix, PAGE_SIZE, S3_FILES_EVENT, S3_ITEMS_EVENT, s3ItemsPayload, s3ItemsRequest, SYNC_DOWNLOADS_PER_CALL, SYNC_VERIFY_PER_CALL, syncS3Context, withSuffix, WRITE_TAG,
  type S3FolderCheck, type S3ItemsRequest, type S3ShowRefused, type S3SyncConfig, type S3SyncResult,
} from './files.js';
export { DELETES_PER_CALL, dispatchS3Context, MAX_MOVE_OBJECTS } from './items.js';
export * from './declaration.js';
export * from './vertical.js';
export * from './presign.js';
