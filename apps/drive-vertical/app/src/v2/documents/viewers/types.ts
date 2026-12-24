import type { Space } from '../../data';

/** Everything a viewer is given: one version of one file, and where to begin in it. */
export type ViewerProps = {
  file: { id: string; versionId: string; name: string; mime: string };
  space: Space;
  /** The version's bytes. The address checks who asks, and never changes what it answers. */
  url: string;
  /** Text to find and mark: the quote a fact rests on. */
  mark?: string;
};
