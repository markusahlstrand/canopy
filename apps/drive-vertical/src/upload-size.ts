/**
 * The largest file the app, a link or an assistant may upload (`upload-limit.ts` says why). Apart from the
 * reader so that the browser can say no before it sends anything.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/**
 * The largest file an upload link takes: what the platform moves to a space's own storage in one piece
 * (`FILE_SOURCE_MAX_FILE_BYTES`). Text stays at {@link MAX_UPLOAD_BYTES}: it is decoded to be checked.
 */
export const MAX_LINK_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD = `${MAX_UPLOAD_BYTES / 1024 / 1024} MB`;
