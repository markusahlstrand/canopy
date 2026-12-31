import { lazy, type ReactNode } from 'react';
import { versionContentUrl } from '../../api';
import { isSealed, sealedEnding } from '@canopy/scope-drive/spec/model';
import { fetched } from '../../updated';
import type { File, FileVersion } from '../api.generated';
import type { Space } from '../data';
import { Loading, SectionLink } from '../ui';
import { isText } from './edit/state';
import { Guarded, View, viewerFor } from './viewers';
import type { Saving } from './viewers/types';
import { kindName, kindOf, useChosen } from './viewers/own';

const OwnFrame = lazy(fetched(() => import('./viewers/frame')));

type Props = { file: File; version: FileVersion; space: Space; /** Text to find and mark: the quote a fact rests on. */ mark?: string; saving?: Saving | 'asking' };

/** Said in the place of what an encrypted file holds. `children`: how to get it. */
export const Encrypted = ({ children = 'Download it' }: { children?: ReactNode }) => (
  <p>
    This file is encrypted. Canopy cannot read what is in it, so it is not shown here and is not found by a search in its text. {children} and open it with the key or password it was
    encrypted with.
  </p>
);

/** One version of a document, shown by the viewer chosen for its kind or the one that comes with Canopy (viewers/). */
export function Preview({ file, version, space, mark, saving }: Props) {
  const url = versionContentUrl(file.id, version.id, space.site.slug);
  const named = { name: file.name, mime: version.mime };
  const kind = kindOf(named);
  const builtIn = viewerFor(named);
  const { chosen, waiting } = useChosen(space, { id: file.id, ...named }, builtIn?.id);
  if (version.source !== 'blob') return <p>This version is kept where it came from, and can’t be shown here.</p>;
  const props = { file: { id: file.id, versionId: version.id, ...named }, space, url, mark };
  const byCanopy = builtIn ? (
    <View viewer={builtIn} {...props} />
  ) : sealedEnding(file.name) === '.locked' ? (
    <p>
      This file is encrypted with a password. Open it with the viewer Locked notes, which you <SectionLink href="/settings/viewers">add in Settings</SectionLink>.
    </p>
  ) : isSealed(file.name, version.mime) ? (
    <Encrypted>
      <a href={url} download={file.name}>Download it</a>
    </Encrypted>
  ) : (
    <p>
      Canopy cannot show {kindName(kind)}. <a href={url} download={file.name}>Download it</a>, or <SectionLink href="/settings/viewers">add a viewer</SectionLink>.
    </p>
  );
  const saves = !!chosen?.saves && isText(file, version);
  return (
    <div className="panel preview" data-viewer={chosen ? 'own' : builtIn?.id}>
      {waiting || (saves && saving === 'asking') ? (
        <Loading as="fill">Loading preview…</Loading>
      ) : chosen ? (
        <Guarded url={url + chosen.row.updated_at}>
          <OwnFrame key={chosen.id + chosen.row.updated_at} viewer={chosen} size={version.size ?? null} instead={byCanopy} {...props} saving={saves ? saving : undefined} />
        </Guarded>
      ) : (
        byCanopy
      )}
    </div>
  );
}
