import type { DriveClient } from '../api.generated';
import type { Space } from '../data';
import { useWrite } from './write';
type Source = Awaited<ReturnType<DriveClient['getSource']>> & { signIn?: unknown; waiting?: number };
type Send = { state: string; error: string | null; attempts: number };
const providers: Record<string, string> = {
  'canopy.a3doc': 'a3doc',
  'canopy.s3': 'NAS / S3',
  'canopy.qonto': 'Qonto',
  'canopy.github': 'GitHub',
};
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
  if (!source && !send) return null;
  return (
    <div className="panel editor">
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
          Last sync {new Date(info.report.at).toLocaleString()} · {info.report.read} of {info.report.total} read
        </small>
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
          Send failed · {send.error || 'The source did not accept the file.'}
          {writable && fileId && !info?.signIn && source?.provider === 'canopy.a3doc' && (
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
      <a href={'/?site=' + encodeURIComponent(space.site.slug)}>Open {space.site.name} in v1 → Space settings</a>
    </div>
  );
}
