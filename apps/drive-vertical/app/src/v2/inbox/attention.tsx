import { DocLink } from '../document-panel/context';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ApiError, flowDeliveries, getSpaceMail, type SpaceMail } from '../../api';
import { inV1 } from '../../address';
import { spaceLink } from '../../space-navigation';
import { reads, useActive, useReads, useSources, type Space } from '../data';
import { Empty, Loading, ReadError, SectionLink, SpaceLabel } from '../ui';
import { outcome, reason, subscribe } from './approvals';

function OpenSpace({ space }: { space: Space }) {
  return (
    <a target="_blank" rel="noopener" href={inV1(spaceLink(space.site.slug))}>
      Open {space.site.name} in v1
    </a>
  );
}

// These v1 endpoints have no read subscription. Recheck permissions on return.
function useLookup<T>(load: () => Promise<T>, key: string, poll = false) {
  const active = useActive();
  const [result, set] = useState<{ key?: string; data?: T; error?: string }>({});
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let generation = 0;
    let loading = false;
    function refresh() {
      loading = true;
      const current = ++generation;
      load().then(
        (data) => {
          if (current === generation) {
            loading = false;
            set({ key, data });
          }
        },
        (e) => {
          if (current === generation) {
            loading = false;
            set({ key, error: reason(e) });
          }
        },
      );
    }
    refresh();
    const timer = poll
      ? window.setInterval(() => {
          if (!document.hidden && !loading) refresh();
        }, 60000)
      : undefined;
    window.addEventListener('focus', refresh);
    return () => {
      generation++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [active, key, attempt, poll]);
  // What was found stays while it is looked up again. Another key's answer does not.
  const { data, error }: typeof result = poll || result.key === key ? result : {};
  return { data, error, loading: data === undefined && !error, retry: () => retry((n) => n + 1) };
}

async function addressFor(slug: string): Promise<SpaceMail | null> {
  try {
    return await getSpaceMail(slug);
  } catch (e) {
    if (e instanceof ApiError && [403, 404, 503].includes(e.status)) return null;
    throw e;
  }
}

function Address({ space }: { space: Space }) {
  const { slug } = space.site;
  const { data, error, loading, retry } = useLookup(() => addressFor(slug), slug);
  if (error)
    return (
      <div className="row" role="alert">
        {space.site.name} · Forwarding address · {error}{' '}
        <wa-button appearance="outlined" size="small" onClick={retry}>
          Try again
        </wa-button>
      </div>
    );
  if (loading)
    return (
      <div className="row">
        <Loading as="line">Loading forwarding addresses…</Loading>
      </div>
    );
  if (!data || (!data.address && data.connected)) return null;
  const { address } = data;
  return (
    <div className="row">
      <div className="grow">
        <SpaceLabel space={space} />
        {data.connected && address ? (
          <>
            <strong>{address.address}</strong>
            <div>
              This space now mirrors a connected source, so mail sent here can't be filed until it is disconnected.
            </div>
          </>
        ) : address ? (
          <>
            <div>
              Forward mail to <strong>{address.address}</strong> to save each message and its attachments in Mail/.
            </div>
            <small>
              {address.allowlist.length
                ? 'Only from ' + address.allowlist.join(', ') + '.'
                : 'Anyone who knows this address can send mail here.'}
            </small>
          </>
        ) : (
          <div>No forwarding address yet.</div>
        )}
        <div>
          <OpenSpace space={space} /> and choose Space settings → Email to this space.
        </div>
      </div>
    </div>
  );
}

export function Attention({ visible, onCount }: { visible: Space[]; /** Told how many problems there are, once that is known. */ onCount?: (n: number) => void }) {
  const sources = useSources(visible);
  const { revision } = useSyncExternalStore(subscribe, outcome);
  const failures = useLookup(
    () => flowDeliveries({ state: 'failed', limit: 200 }),
    JSON.stringify([revision, visible.map((s) => s.site.slug)]),
    true,
  );
  const known = !failures.loading && !sources.some((r) => r.loading);
  const number =
    sources.filter(({ data, error }) => !error && data?.source && data.signIn).length +
    (failures.data?.filter((d) => d.state === 'failed' && visible.some((s) => s.site.slug === d.space)).length ?? 0);
  useEffect(() => {
    if (known) onCount?.(number);
  }, [known, number, onCount]);
  return (
      <section className="inbox-attention">
        <h2>Needs attention</h2>
        <div className="panel">
          {sources.map(({ space, data, error }) => {
            if (error) return <ReadError key={space.site.slug} space={space} name="Connected source" error={error} />;
            if (!data?.source || !data.signIn) return null;
            return (
              <div className="row" key={space.site.slug}>
                <div className="grow">
                  <SpaceLabel space={space} />
                  <div>
                    {data.source.account} needs a new sign-in.{' '}
                    {!!data.waiting && (
                      <>
                        {' '}
                        {data.waiting} {data.waiting === 1 ? 'send' : 'sends'} waiting.
                      </>
                    )}
                  </div>
                  <SectionLink href={'/settings/spaces/' + space.site.slug}>See it in Settings</SectionLink>
                </div>
              </div>
            );
          })}
          {failures.error && (
            <div role="alert" className="row">
              Failed deliveries · {failures.error}{' '}
              <wa-button appearance="outlined" size="small" onClick={failures.retry}>
                Try again
              </wa-button>
            </div>
          )}
          {failures.data?.map((d) => {
            const space = visible.find((s) => s.site.slug === d.space);
            if (!space || d.state !== 'failed') return null;
            const why = d.detail.error ?? d.detail.reason;
            return (
              <div className="row" key={JSON.stringify([d.space, d.flowId, d.fileId, d.versionId])}>
                <div className="grow">
                  <SpaceLabel space={space} /> · {d.flowName}
                  <div>
                    <DocLink space={space} source={{ fileId: d.fileId, versionId: d.versionId, name: d.fileName ?? undefined }}>
                      {d.fileName || d.fileId}
                    </DocLink>{' '}
                    · Delivery failed. {typeof why === 'string' && why}
                  </div>
                  <OpenSpace space={space} /> and check Flows before retrying.
                </div>
              </div>
            );
          })}
          {(failures.loading || sources.some((r) => r.loading)) && (
            <div className="row">
              <Loading as="line">Checking what needs attention…</Loading>
            </div>
          )}
          {known && !number && !failures.error && !sources.some((r) => r.error) && <Empty>Nothing needs attention.</Empty>}
          {!!failures.data?.length && <div className="row muted">
            Inbox shows up to 200 failed flow deliveries. Check individual upload errors on the file in{' '}
            <a href="/v1">v1</a>.
          </div>}
        </div>
      </section>
  );
}

export function Addresses({ visible }: { visible: Space[] }) {
  return (
    <section className="inbox-addresses" aria-label="Forwarding addresses">
      <h2>Forwarding addresses</h2>
      <p className="muted">Mail forwarded to a space is saved there as files. There’s no connected mailbox here yet.</p>
      <div className="panel">
        {visible.map((space) => (
          <Address key={space.site.slug} space={space} />
        ))}
      </div>
    </section>
  );
}
