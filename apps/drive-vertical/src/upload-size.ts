/**
 * How large a file may be (`upload-limit.ts` says why). Apart from the reader, so that the browser can say no before
 * it sends anything.
 */
const MB = 1024 * 1024;
/** Up to here a file is read whole before it is stored. A larger one goes to the store as it arrives. */
export const HELD_BYTES = 25 * MB;
/** The largest file kept in Canopy. Cloudflare takes no request over 100 MB (of a million bytes), whatever we say. */
export const MAX_UPLOAD_BYTES = 95 * MB;
/** The largest file that is sent on from here to a space's own storage or source: Substrat's `FILE_SOURCE_MAX_FILE_BYTES`. */
export const MAX_SENT_BYTES = 50 * MB;
export const inMb = (bytes: number) => `${bytes / MB} MB`;
/** The largest file that may be put through Canopy into a space: `connected` when its files go on to a source. */
export const largestThrough = (connected: boolean) => (connected ? MAX_SENT_BYTES : MAX_UPLOAD_BYTES);
