import type { DriveClient } from '../api.generated';
import { connectorOf } from '../../source-abilities';
import { sourceLabel } from '../../source-notes';

export type SourceRead = Awaited<ReturnType<DriveClient['getSource']>>;
export type Connected = NonNullable<SourceRead['source']>;
/** Where a connection would take a space's files from. `same`: the account it has now, whatever its credential. Which one another login is for shows only once it is entered. */
export type Target = { provider: string; folder: string; same: boolean };
export type Warning = { title: string; confirm: string; lines: string[] };

/** A folder as the server keeps it, whatever slashes or spaces were typed around it. */
export const folderPath = (folder: string) =>
  folder.split('/').map((part) => part.trim()).filter(Boolean).join('/');
const folderName = (folder: string) => (folderPath(folder) ? `the folder “${folderPath(folder)}”` : 'every folder');
/** The address of what is connected, so that a warning agreed to is about what is there when it is sent. */
export const placeOf = ({ source }: SourceRead) => (source ? JSON.stringify([source.connectionId, folderPath(source.folder)]) : '');

const LEFT_OUT = 'A file whose name is already taken here is left out, and listed as not updated.';
const waits = (waiting: number, label: string) => (waiting === 1 ? `1 file is waiting to be sent to ${label}.` : `${waiting} files are waiting to be sent to ${label}.`);
/** What becomes of files on their way to a source that is asked after the version, where its user may upload at all. */
const unsent = ({ source, waiting = 0 }: SourceRead, fate: string) =>
  source && connectorOf(source.provider).uploads?.when === 'after-version' && (source.canUpload || waiting)
    ? [(waiting ? waits(waiting, sourceLabel(source.provider)) + ' ' : '') + `Anything not yet sent to ${sourceLabel(source.provider)} ${fate}`]
    : [];

/** What this connection does to a space that is connected already, or null when it only signs in again. */
export function replacing(space: string, read: SourceRead, to: Target): Warning | null {
  const { source } = read;
  if (!source) return null;
  const from = sourceLabel(source.provider), next = sourceLabel(to.provider);
  if (source.provider !== to.provider || !to.same) {
    const other = from === next ? `another ${next} account` : next;
    return {
      title: `Replace where ${space} gets its files`,
      confirm: 'Replace',
      lines: [
        `${space} then reads ${other} instead of ${from} · ${source.account}.`,
        'Every file already here stays, but is no longer updated. While the space is connected, it still can’t be renamed, moved or deleted here.',
        `Its files are added beside them. ${LEFT_OUT}`,
        ...unsent(read, 'isn’t sent, and stays here.'),
        'Nothing is replaced until the new one works.',
        `Nothing changes in ${from === next ? 'either account' : `${from} or ${next}`}.`,
      ],
    };
  }
  if (folderPath(source.folder) === folderPath(to.folder)) return null;
  return {
    title: `Change the ${from} folder of ${space}`,
    confirm: 'Change folder',
    lines: [
      `${space} then reads ${folderName(to.folder)} instead of ${folderName(source.folder)}.`,
      'Every file already here stays. Those that aren’t in the new folder are no longer updated, and while the space is connected they still can’t be renamed, moved or deleted here.',
      `The files in the new folder are added. ${LEFT_OUT}`,
      ...unsent(read, 'stops. Open the file and choose Retry to send it to the new folder.'),
      `Nothing changes in ${from}.`,
    ],
  };
}

/** What disconnecting leaves behind. */
export function disconnecting(space: string, read: SourceRead): Warning {
  const label = sourceLabel(read.source?.provider);
  return {
    title: `Disconnect ${space} from ${label}`,
    confirm: 'Disconnect',
    lines: [
      `Every file and folder stays in ${space}. They become ordinary ones, which can be renamed, moved and deleted here.`,
      `Nothing new arrives from ${label}, and what is here is no longer updated.`,
      ...unsent(read, 'isn’t sent, and stays here.'),
      `Nothing changes in ${label}. To connect again, someone has to enter its details again.`,
    ],
  };
}
