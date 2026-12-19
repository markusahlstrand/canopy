import type { DriveClient } from '../api.generated';
import type { Space } from '../data';
import { SectionLink } from '../ui';
import { useWrite } from './write';
type Source = Awaited<ReturnType<DriveClient['getSource']>> & { signIn?: unknown; waiting?: number };
type Send = { state: string; error: string | null; attempts: number };
export function SourceNote({
  space,
  info,
  send,
  fileId,
  writable,
}: {
  space: Space;
  info?: Source;
  send?: Send | null;
  fileId?: string;
  writable: boolean;
}) {
  const { run, busy, status } = useWrite(space);
  const source = info?.source;
  // Only what needs the person, or explains what is missing here. The rest is in Connections.
  const signIn = !!info?.signIn || send?.state === 'waiting';
  const readOnly = !!source && !source.canUpload && writable;
  const failed = send?.state === 'failed';
  if (!signIn && !readOnly && !failed) return null;
  return (
    <div className="source-note">
      {signIn && (
        <p role="status">
          Waiting for sign-in{info?.waiting ? ' · ' + info.waiting + ' queued' : ''}.{' '}
          <SectionLink href={'/v2/connections#source-' + space.site.slug}>Sign in</SectionLink>
        </p>
      )}
      {readOnly && <p>Read only here: add and change files at the source.</p>}
      {failed && (
        <div role="alert">
          Send failed · {send.error || 'The source did not accept the file.'}
          {writable && fileId && !info?.signIn && source?.canUpload && (
            <wa-button
              size="small"
              disabled={busy}
              onClick={() => run([fileId, send.attempts], (client) => client.retrySourceSend({ fileId }))}
            >
              Retry
            </wa-button>
          )}
        </div>
      )}
      {status}
    </div>
  );
}
