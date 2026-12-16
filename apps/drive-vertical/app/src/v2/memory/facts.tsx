import { useState } from 'react';
import { ROOT_FOLDER_ID } from '../../api';
import { reads, useRead, type Space } from '../data';
import { Loading, ReadError, Empty } from '../ui';
import { Evidence, matches, searchable } from './evidence';

type Props = { space: Space; query: string };
function FileFacts({ space, query, id }: { id: string } & Props) {
  const { data, error, loading } = useRead(space, reads.fileGraph({ fileId: id }));
  const facts = data?.claims.filter((c) => c.status === 'accepted' && matches(searchable(c), query));
  return (
    <>
      <ReadError name="Document facts" error={error} space={space} />
      {loading && <Loading />}
      {facts?.map((c) => (
        <div className="row" key={c.id}>
          <Evidence space={space} claim={c} />
        </div>
      ))}
    </>
  );
}
export function Facts({ space, query, after }: Props & { after?: string }) {
  const {
    data: raw,
    error,
    loading,
  } = useRead(space, reads.listSubtreeFiles({ folderId: ROOT_FOLDER_ID, limit: 20, after }));
  // The generated batch type unwraps entries even for cursor-based operations.
  // Subtree pages are ordered by file id and resume after the last id.
  const data: { entries: { id: string }[]; next?: string | null } | undefined = Array.isArray(raw)
    ? { entries: raw, next: raw.length === 20 ? raw.at(-1)?.id : null }
    : raw;
  const [more, setMore] = useState('');
  return (
    <>
      <ReadError name="Files" error={error} space={space} />
      {loading && <Loading />}
      {data && (
        <div className="panel fact-list">
          {data.entries.map((f) => (
            <FileFacts space={space} query={query} key={f.id} id={f.id} />
          ))}
          <Empty>No matching facts in these {data.entries.length} documents.</Empty>
        </div>
      )}
      {data?.next &&
        (more === data.next ? (
          <Facts key={more} space={space} query={query} after={more} />
        ) : (
          <wa-button onClick={() => setMore(data.next!)}>Search next 20 documents in {space.site.name}</wa-button>
        ))}
    </>
  );
}
