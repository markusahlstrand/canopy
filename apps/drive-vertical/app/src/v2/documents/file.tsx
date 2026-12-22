import { useState } from 'react';
import { Download } from 'lucide-react';
import { versionContentUrl } from '../../api';
import { reads, useRead } from '../data';
import { About, SourceStatus, type Props } from './about';
import { Actions } from './actions';
import { abilities } from './abilities';
import { useChanges } from './changes';
import { History } from './history';
import { Preview } from './preview';
import './sections.css';

export type { Props };
export const SIDES = ['About', 'History'] as const;
export type Side = (typeof SIDES)[number];

/** Rename, move, delete, and who may open it. */
export function FileMenu({ space, file, canWrite }: Props) {
  const source = useRead(space, reads.getSource());
  const details = useRead(space, reads.fileDetails({ fileId: file.id }));
  const connection = source.data?.source ?? null;
  const can = abilities({ known: !source.error && !!source.data, canWrite, connection });
  const changes = useChanges(space, !!connection, details.data?.send?.state === 'sending');
  return <Actions item={file} space={space} can={can} busy={changes.busy(file.id)} />;
}
export function DownloadLink({ space, file, version }: Props) {
  if (version?.source !== 'blob') return null;
  return (
    <a className="icon-button" href={versionContentUrl(file.id, version.id, space.site.slug)} download={file.name} aria-label="Download" title="Download">
      <Download size={18} aria-hidden />
    </a>
  );
}

/** A choice of a few, one of them on. */
export function Segments<T extends string>({ of, on, onPick, label }: { of: readonly T[]; on: T; onPick: (one: T) => void; label: string }) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {of.map((one) => (
        <button key={one} type="button" aria-pressed={one === on} onClick={() => onPick(one)}>
          {one}
        </button>
      ))}
    </div>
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
      {version ? <Preview key={version.id} {...props} version={version} /> : <p>No stored content available</p>}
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
