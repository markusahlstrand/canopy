import type { Connection } from './uploads';

/**
 * What may be done with what a folder holds. The one place that decides it, from the folder, the person's
 * access and the space's own source, never from which connector that source is.
 * Today nothing in a connected space can be changed here. When a source says what it takes (#510), this reads it.
 */
export function abilities({ known, canWrite, connection }: { known: boolean; canWrite: boolean; connection: Connection }) {
  const own = known && canWrite && !connection;
  return { create: own, rename: own, move: own, trash: own };
}
export type Abilities = ReturnType<typeof abilities>;
