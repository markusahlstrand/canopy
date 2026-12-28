import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Space } from '../data';
import { Delete, deleteForGood, Name } from './actions';
import { Notice, useNotices } from './notices';
import { docs, makeFolder, renameTo, takeAway, type DocChange } from './queue';

/** Past this many from one space, they are told as one. */
const MOST_SEPARATE = 3;
const named = (change: DocChange) => change.op === 'create-folder' || change.op === 'rename';

/**
 * What was asked of the documents and was not done. It was drawn at once, so it is put back as it was and
 * said here, in the corner, wherever the person has gone since. What went well says nothing.
 */
export function DocumentChanges({ spaces }: { spaces: Space[] }) {
  const { corner } = useNotices();
  const [other, another] = useState<{ space: Space; change: DocChange }>();
  const [recount, again] = useState<{ space: Space; change: DocChange }>();
  const [all, showAll] = useState<string>();
  const queues = spaces.map((space) => ({ space, queue: docs(space) }));
  const sending = queues.some(({ queue }) => queue.sending);
  const reason = (change: DocChange) => `${change.not}. ${change.error}`;
  const notes = queues.flatMap(({ space, queue }) => {
    const failed = queue.failed;
    const prefix = spaces.length > 1 ? space.site.name + ' · ' : '';
    const actions = (change: DocChange) => (
      <>
        {change.unnamed ? null : change.refusal === 412 && change.review ? (
          <wa-button size="small" variant="brand" onClick={() => again({ space, change })}>
            Count again
          </wa-button>
        ) : (
          <>
            {named(change) && change.refusal && change.name && (
              <wa-button size="small" variant="brand" onClick={() => another({ space, change })}>
                Pick another name
              </wa-button>
            )}
            <wa-button size="small" onClick={() => void queue.again(change)}>
              Try again
            </wa-button>
          </>
        )}
        <wa-button size="small" appearance="plain" onClick={() => queue.discard(change.id)}>
          Dismiss
        </wa-button>
      </>
    );
    if (failed.length > MOST_SEPARATE)
      return [
        <Notice key={space.site.slug + ' many'} id={space.site.slug + ' many'} error holds text={`${prefix}${failed.length} changes were not made.`}>
          <wa-button size="small" onClick={() => failed.forEach((change) => void queue.again(change))} disabled={failed.every((change) => change.unnamed)}>
            Try them again
          </wa-button>
          <wa-button size="small" appearance="plain" onClick={() => showAll(all === space.site.slug ? undefined : space.site.slug)}>
            {all === space.site.slug ? 'Hide' : 'Why'}
          </wa-button>
          <wa-button size="small" appearance="plain" onClick={() => failed.forEach((change) => queue.discard(change.id))}>
            Dismiss
          </wa-button>
          {all === space.site.slug && (
            <ul className="failed-list">
              {failed.map((change) => (
                <li key={change.id}>
                  {reason(change)} <span className="tools">{actions(change)}</span>
                </li>
              ))}
            </ul>
          )}
        </Notice>,
      ];
    return failed.map((change) => (
      <Notice key={change.id} id={change.id} error holds text={prefix + reason(change)}>
        {actions(change)}
      </Notice>
    ));
  });
  return (
    <>
      {corner && createPortal(notes, corner)}
      {/* What is still on its way: a reload for a new version would drop it. */}
      {corner && sending && createPortal(<span className="sr-only" data-holds-reload />, corner)}
      {other && (
        <Name
          space={other.space}
          title="Pick another name"
          where={other.space.site.name}
          label={other.change.kind === 'folder' ? 'Folder name' : 'Name'}
          initial={other.change.newName ?? other.change.name}
          confirm="Try with this name"
          queued={(name) => {
            const queue = docs(other.space);
            const old = other.change;
            queue.discard(old.id);
            void queue.ask(
              old.op === 'create-folder'
                ? makeFolder({ id: old.parentId, path: (old.row as { path: string }).path.replace(/\/?[^/]*$/, '') }, name)
                : renameTo(old.row as never, name),
            );
          }}
          close={() => another(undefined)}
        />
      )}
      {recount && recount.change.review && (
        <Delete
          space={recount.space}
          items={[recount.change.review]}
          close={() => again(undefined)}
          confirm={(seen) => {
            const { space, change } = recount;
            const queue = docs(space);
            queue.discard(change.id);
            void queue.ask(takeAway(change.review!, (client) => deleteForGood(client, change.review!, seen), true));
            again(undefined);
          }}
        />
      )}
    </>
  );
}
