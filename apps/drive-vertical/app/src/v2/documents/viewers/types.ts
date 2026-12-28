import type { Space } from '../../data';

/** Everything a viewer is given: one version of one file, and where to begin in it. */
export type ViewerProps = {
  file: { id: string; versionId: string; name: string; mime: string };
  space: Space;
  /** The version's bytes. The address checks who asks, and never changes what it answers. */
  url: string;
  /** A new address for the same bytes, where `url` is a link that runs out. Without it `url` stays good. */
  renew?: () => Promise<string>;
  /** Text to find and mark: the quote a fact rests on. */
  mark?: string;
  /** Where the person may change the file. Only the newest version is given it. `asking`: not known yet. */
  saving?: Saving | 'asking';
};
export type Saving = {
  /** Whether something is changed and not saved: the viewer is then kept as it is. */
  changing: (now: boolean) => void;
  /** The version the viewer itself just made. */
  saved: (id: string) => void;
};
