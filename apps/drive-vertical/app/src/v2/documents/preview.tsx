import { lazy } from 'react';
import { versionContentUrl } from '../../api';
import { isLockedName } from '../../../../src/editable-text';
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

/** One version of a document, shown by the viewer chosen for its kind or the one that comes with Canopy (viewers/). */
export function Preview({ file, version, space, mark, saving }: Props) {
  const url = versionContentUrl(file.id, version.id, space.site.slug);
  const named = { name: file.name, mime: version.mime };
  const kind = kindOf(named);
  const locked = isLockedName(file.name);
  // What is in it is of no use to anyone before it is opened with its password.
  const builtIn = locked ? undefined : viewerFor(named);
  const { chosen, waiting } = useChosen(space, { id: file.id, ...named }, builtIn?.id);
  if (version.source !== 'blob') return <p>This version is kept where it came from, and can’t be shown here.</p>;
  const props = { file: { id: file.id, versionId: version.id, ...named }, space, url, mark };
  const byCanopy = builtIn ? (
    <View viewer={builtIn} {...props} />
  ) : locked ? (
    <p>
      This file is locked with a password. Open it with the viewer Locked notes, which you <SectionLink href="/settings/viewers">add in Settings</SectionLink>.
    </p>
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
