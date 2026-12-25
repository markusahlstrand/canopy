import { lazy } from 'react';
import { versionContentUrl } from '../../api';
import { isLockedName } from '../../../../src/editable-text';
import { fetched } from '../../updated';
import type { File, FileVersion } from '../api.generated';
import type { Space } from '../data';
import { Loading, SectionLink } from '../ui';
import { isEditable } from './edit/state';
import { Guarded, View, viewerFor } from './viewers';
import type { Saving } from './viewers/types';
import { fitting, kindOf, kindName, mayHaveOwn, useOwnViewers, usePicked } from './viewers/own';

const OwnFrame = lazy(fetched(() => import('./viewers/frame')));

type Props = { file: File; version: FileVersion; space: Space; /** Text to find and mark: the quote a fact rests on. */ mark?: string; saving?: Saving | 'asking' };

/** One version of a document, shown by the viewer chosen for its kind or the one that comes with Canopy (viewers/). */
export function Preview({ file, version, space, mark, saving }: Props) {
  const url = versionContentUrl(file.id, version.id, space.site.slug);
  const { viewers, loading } = useOwnViewers();
  const picked = usePicked(file.id);
  if (version.source !== 'blob') return <p>This version is kept where it came from, and can’t be shown here.</p>;
  if (isLockedName(file.name))
    return (
      <div className="panel preview">
        <p>Open with Locked Notes in v1.</p>
      </div>
    );
  const named = { name: file.name, mime: version.mime };
  const kind = kindOf(named);
  const own = fitting(viewers, named, space);
  const builtIn = viewerFor(named);
  // What was picked for this file, then what is always used for its kind. Where Canopy has nothing, one that can.
  const chosen =
    picked === builtIn?.id && builtIn
      ? undefined
      : (own.find((v) => v.id === picked) ?? own.find((v) => v.kinds.includes(kind) && !v.everyone) ?? own.find((v) => v.kinds.includes(kind)) ?? (builtIn ? undefined : own[0]));
  const props = { file: { id: file.id, versionId: version.id, ...named }, space, url, mark };
  const byCanopy = builtIn ? (
    <View viewer={builtIn} {...props} />
  ) : (
    <p>
      Canopy cannot show {kindName(kind)}. <a href={url} download={file.name}>Download it</a>, or <SectionLink href="/settings/viewers">add a viewer</SectionLink>.
    </p>
  );
  const saves = !!chosen?.saves && isEditable(file, version);
  return (
    <div className="panel preview" data-viewer={chosen ? 'own' : builtIn?.id}>
      {(!chosen && loading && (!builtIn || mayHaveOwn(kind))) || (saves && saving === 'asking') ? (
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
