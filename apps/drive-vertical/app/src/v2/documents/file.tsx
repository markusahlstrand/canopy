import { useState } from 'react';
import { Download } from 'lucide-react';
import { versionContentUrl } from '../../api';
import { reads, useRead } from '../data';
import { About, SourceStatus, type Props } from './about';
import { Actions } from './actions';
import { AtSource } from './at-source';
import { abilities } from './abilities';
import { useChanges } from './changes';
import { History } from './history';
import { OpenWith } from './open-with';
import { playedAs } from './source-media';
import { connectorOf } from '../../source-abilities';
import { Newest } from './edit/newest';
import { Segments } from './segments';
import './sections.css';

export type { Props };
export { Segments };
export const SIDES = ['About', 'History'] as const;
export type Side = (typeof SIDES)[number];

/** What shows it, rename, move, delete, and who may open it. */
export function FileMenu({ space, file, version, canWrite }: Props) {
  const [asking, ask] = useState(false);
  const source = useRead(space, reads.getSource());
  const details = useRead(space, reads.fileDetails({ fileId: file.id }));
  const connection = source.data?.source ?? null;
  const can = abilities({ known: !source.error && !!source.data, canWrite, connection });
  const changes = useChanges(space, !!connection, details.data?.send?.state === 'sending');
  // What a viewer can be chosen for: what Canopy holds, or can play from the storage.
  const mime = version ? (version.source === 'blob' ? version.mime : undefined) : connection && connectorOf(connection.provider).opens ? playedAs(file.name) : undefined;
  return (
    <>
      <Actions item={file} space={space} can={can} busy={changes.busy(file.id)} openWith={mime !== undefined ? () => ask(true) : undefined} />
      {asking && mime !== undefined && <OpenWith space={space} file={file} mime={mime} atSource={!version} onClose={() => ask(false)} />}
    </>
  );
}
export function DownloadLink({ space, file, version }: Props) {
  if (version?.source !== 'blob') return null;
  return (
    <a className="icon-button" href={versionContentUrl(file.id, version.id, space.site.slug)} download={file.name} aria-label="Download" title="Download">
      <Download size={18} aria-hidden />
    </a>
  );
}

/** A document's own page: the preview, and beside it what is known about it and what has happened to it. */
export function FileView(props: Props) {
  const { version } = props;
  const [side, show] = useState<Side>('About');
  return (
    <>
    <SourceStatus {...props} />
    <div className="file-view">
      {version ? <Newest key={props.file.id} {...props} version={version} /> : <AtSource space={props.space} file={props.file} />}
      <div className="file-side">
        <Segments of={SIDES} on={side} onPick={show} label="Document sections" />
        <div hidden={side !== 'About'}>
          <About {...props} />
        </div>
        {side === 'History' && <History {...props} />}
      </div>
    </div>
    </>
  );
}
