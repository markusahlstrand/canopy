/**
 * The largest file the app, a link or an assistant may upload (`upload-limit.ts` says why). Apart from the
 * reader so that the browser can say no before it sends anything.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD = `${MAX_UPLOAD_BYTES / 1024 / 1024} MB`;
