import { providers, timestamp } from './display';
import type { DriveClient } from '../api.generated';
import type { Space } from '../data';
import { SectionLink } from '../ui';
import { useWrite } from './write';
type Source = Awaited<ReturnType<DriveClient['getSource']>> & { signIn?: unknown; waiting?: number };
type Send = { state: string; error: string | null; attempts: number; unconfirmed?: boolean };
export function SourceNote({
  space,
  info,
  send,
  fileId,
  writable,
  compact = false,
}: {
  space: Space;
  info?: Source;
  send?: Send | null;
  fileId?: string;
  writable: boolean;
  /** One quiet line for the source, where the page has a header of its own. Waiting and failures stay as they are. */
  compact?: boolean;
}) {
  const { run, busy, status } = useWrite(space);
  const source = info?.source;
  if (!source && !send) return null;
  return (
    <div className={compact ? 'source-note' : 'panel editor'}>
      {compact ? (
        source && (
          <small>
            {providers[source.provider] ?? source.provider} · {source.account} · {source.folder} ·{' '}
            {source.canUpload && writable ? 'Uploads allowed' : 'Source files are read only'}
            {info?.report && ` · Last sync ${timestamp(info.report.at)} · ${info.report.read} of ${info.report.total} read`}
          </small>
        )
      ) : (
        <>
          {source && (
            <>
              <strong>
                {providers[source.provider] ?? source.provider} · {source.account}
              </strong>
              <small>
                {source.folder} · {source.canUpload && writable ? 'Uploads allowed' : 'Source files are read only'}
              </small>
            </>
          )}
          {info?.report && (
            <small>
              Last sync {timestamp(info.report.at)} · {info.report.read} of {info.report.total} read
            </small>
          )}
        </>
      )}
      {(!!info?.signIn || send?.state === 'waiting') && (
        <p role="status">
          Waiting for sign-in{info?.waiting ? ' · ' + info.waiting + ' queued' : ''}. Held files send automatically
          after sign-in.
        </p>
      )}
      {send?.state === 'sending' && <p role="status">Sending to source…</p>}
      {send?.state === 'failed' && (
        <div role="alert">
          {send.unconfirmed ? send.error : <>Send failed · {send.error || 'The source did not accept the file.'}</>}
          {writable && fileId && !info?.signIn && source?.canUpload && (
            <wa-button
              disabled={busy}
              onClick={() => run([fileId, send.attempts], (client) => client.retrySourceSend({ fileId }))}
            >
              Retry
            </wa-button>
          )}
        </div>
      )}
      {status}
      <SectionLink href={'/v2/connections#source-' + space.site.slug}>See {space.site.name} in Connections</SectionLink>
    </div>
  );
}
