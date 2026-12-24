import { sourceAbilities } from '../../source-abilities';
import type { Connection } from './uploads';

/**
 * What may be done with what a folder holds. The one place that decides it, from the folder, the person's
 * access and what the space's own source says it can do, never from which connector that source is.
 */
export function abilities({ known, canWrite, connection }: { known: boolean; canWrite: boolean; connection: Connection }) {
  const may = known && canWrite;
  const source = sourceAbilities(connection);
  return {
    create: may && source.createFolder,
    rename: may && source.rename,
    move: may && source.move,
    /** New content for a file that is there. */
    edit: may && source.newVersions,
    trash: may && source.delete,
    /** Canopy's own trash takes files only; a source deletes a folder with all in it. */
    trashFolder: may && source.delete && !!connection,
    /** The files live at a source: a change is asked for there, and a delete is for good. */
    elsewhere: !!connection,
    /** How much one change may take, or null for no limit. */
    limits: source.limits,
  };
}
export type Abilities = ReturnType<typeof abilities>;
