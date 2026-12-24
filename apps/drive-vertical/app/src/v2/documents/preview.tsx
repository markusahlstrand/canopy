import { versionContentUrl } from '../../api';
import { isLockedName } from '../../../../src/editable-text';
import type { File, FileVersion } from '../api.generated';
import type { Space } from '../data';
import { View, viewerFor } from './viewers';

type Props = { file: File; version: FileVersion; space: Space; /** Text to find and mark: the quote a fact rests on. */ mark?: string };

/** One version of a document, shown by the viewer for its kind (viewers/). */
export function Preview({ file, version, space, mark }: Props) {
  const url = versionContentUrl(file.id, version.id, space.site.slug);
  if (version.source !== 'blob') return <p>External version. Open the source in v1.</p>;
  const viewer = isLockedName(file.name) ? undefined : viewerFor({ name: file.name, mime: version.mime });
  return (
    <div className="panel preview" data-viewer={viewer?.id}>
      {viewer ? (
        <View viewer={viewer} file={{ id: file.id, versionId: version.id, name: file.name, mime: version.mime }} space={space} url={url} mark={mark} />
      ) : isLockedName(file.name) ? (
        <p>Open with Locked Notes in v1.</p>
      ) : (
        <p>
          No built-in preview. <a href={url} download={file.name}>Download it</a>, or try installed viewers in v1.
        </p>
      )}
    </div>
  );
}
