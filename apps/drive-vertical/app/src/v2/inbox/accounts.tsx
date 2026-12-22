import { useState } from 'react';
import { disconnectMessageSource, type GithubAccount } from '../../api';
import { underWay, useConnects, type Connects } from '../../connects';
import { slackAppManifest } from '@canopy/connector-slack-messages/manifest';
import type { DriveClient } from '../api.generated';
import { Connecting } from '../connections/connecting';
import { reads, type Space, useRead } from '../data';
import { Confirm, Empty, Loading, ReadError } from '../ui';
import { reason } from './approvals';
import { GithubForm, githubFacts, GithubNotices, needsToken } from './github';
import { count, FEED, PROVIDERS, useGithubAccounts, useInboxSpace, useMessageInbox, when } from './inbox-state';
import './style.css';

type Source = Awaited<ReturnType<DriveClient['messageSources']>>['sources'][number];
export type MessageProvider = 'github' | 'slack' | 'feed';

const PROVIDER_ID: Record<MessageProvider, string> = { github: 'canopy.github', slack: 'canopy.slack', feed: FEED };
const PLACE = { prefix: '/messages' } as const;
const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const MANIFEST = JSON.stringify(slackAppManifest(), null, 2);

/**
 * One provider's accounts, for Connections: which are connected and who each reads
 * as, disconnecting one (erasing what was copied, or keeping it), and connecting another. What they
 * bring in lands in the person's own inbox, which is made on first use; the Inbox shows it.
 */
export function MessageAccounts({ provider, active }: { provider: MessageProvider; active: boolean }) {
  const { inbox, error, making, make } = useMessageInbox(active);
  return (
    <div className="message-accounts">
      {error && <p role="alert">{error}</p>}
      {inbox === undefined && !error ? (
        <Loading as="rows" rows={1}>Checking your connections…</Loading>
      ) : inbox === null ? (
        <div className="row">
          <div className="grow">What you connect lands in your own inbox, which nobody else in Canopy can read.</div>
          <wa-button variant="brand" size="small" disabled={making} onClick={make}>
            Set up
          </wa-button>
        </div>
      ) : inbox && !inbox.ready ? (
        <Empty>Setting up your inbox…</Empty>
      ) : inbox ? (
        <Accounts slug={inbox.slug} provider={provider} active={active} />
      ) : null}
    </div>
  );
}

function Accounts({ slug, provider, active }: { slug: string; provider: MessageProvider; active: boolean }) {
  const space = useInboxSpace(slug);
  const sources = useRead(space, reads.messageSources({}));
  const list = (sources.data?.sources ?? []).filter(
    (s) => s.provider === PROVIDER_ID[provider] && (s.state === 'active' || (s.messages > 0 && !s.erased_at)),
  );
  const connects = useConnects(PLACE, active, () => {
    space.saved();
    space.refresh();
  });
  // Left half done, it goes on here. A failure stays until it is closed. One that asks about a stored token shows nothing.
  const going = connects.connects.find((c) => c.provider === PROVIDER_ID[provider] && c.form && (underWay(c) || c.state === 'failed'));
  const github = useGithubAccounts(space, active && provider === 'github' && list.some((s) => s.state === 'active'));
  return (
    <>
      <ReadError space={space} name="Accounts" error={sources.error} />
      {list.map((source) => (
        <Account key={source.id} space={space} source={source} github={github.get(source.id)} connects={connects} busy={!!going} />
      ))}
      {sources.loading ? (
        <Loading as="rows" rows={1}>Checking your connections…</Loading>
      ) : going ? (
        <Connecting key={going.id} connect={going} name={PROVIDERS[going.provider] ?? going.label} connects={connects} problem={reason} />
      ) : (
        <Connect connects={connects} provider={provider} first={!list.length} />
      )}
    </>
  );
}

function Account({ space, source, github, connects, busy }: { space: Space; source: Source; github?: GithubAccount; connects: Connects; busy: boolean }) {
  const [asking, setAsking] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState('');
  async function disconnect(keep: boolean) {
    setAsking(false);
    try {
      await disconnectMessageSource(source.id, keep);
      setReplacing(false);
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    }
  }
  const provider = PROVIDERS[source.provider] ?? source.provider;
  const active = source.state === 'active', feed = source.provider === PROVIDER_ID.feed;
  const tokened = active && source.provider === PROVIDER_ID.github;
  return (
    <div className="row account">
      <div className="grow">
        {source.account_label ?? 'connecting…'}
        {source.receiver_name && <span className="muted"> · reads as {source.receiver_name}</span>}
        {tokened && <small>{githubFacts(github, source.channels)}</small>}
        <small>
          {active ? '' : 'Disconnected · '}
          {feed ? count(source.threads, 'article') : `${count(source.threads, 'conversation')} · ${count(source.messages, 'message')}`}
          {!!source.shown_elsewhere && ` · ${source.shown_elsewhere} more shown under another connection`}
          {source.last_landed_at && ' · updated ' + when(source.last_landed_at)}
        </small>
        {tokened && github && <GithubNotices space={space} github={github} repos={source.channels} landed={!!source.last_landed_at} />}
        {error && <div role="alert">{error}</div>}
      </div>
      {active && (
        <div className="tools">
          {active && !feed && !replacing && !busy && (
            <wa-button
              appearance={tokened && needsToken(github) ? 'accent' : 'outlined'}
              variant={tokened && needsToken(github) ? 'brand' : 'neutral'}
              size="small"
              onClick={() => (tokened ? setReplacing(true) : void connects.start({ provider: source.provider, sourceId: source.id }).catch((e) => setError(reason(e))))}
            >
              {tokened ? 'Replace token' : 'Replace tokens'}
            </wa-button>
          )}
          <wa-button appearance="outlined" size="small" onClick={() => setAsking(true)}>
            {feed ? 'Stop following' : 'Disconnect'}
          </wa-button>
        </div>
      )}
      {tokened && replacing && (
        <GithubForm
          connects={connects}
          provider={source.provider}
          replaces={source.id}
          {...(github?.owner && github.owner !== 'all' ? { owner: github.owner } : {})}
          onClose={() => setReplacing(false)}
        />
      )}
      {asking && (
        <Confirm
          title={feed ? 'Stop following ' + (source.account_label ?? 'this feed') : 'Disconnect ' + provider + ' ' + (source.account_label ?? '')}
          confirm={feed ? 'Stop and erase' : 'Disconnect and erase'}
          onConfirm={() => disconnect(false)}
          onClose={() => setAsking(false)}
        >
          <p>
            Canopy stops reading this {feed ? 'feed' : 'account'} and erases what it copied
            {tokened ? ', except from repositories another of your tokens reads' : ''}.{!feed && ` Nothing changes in ${provider}.`}
          </p>
          <wa-button appearance="plain" size="small" onClick={() => disconnect(true)}>
            {feed ? 'Stop but keep the articles' : 'Disconnect but keep what was copied'}
          </wa-button>
        </Confirm>
      )}
    </div>
  );
}

/** Connect an account of this provider: what to prepare and how far back to start. Its credential goes into the platform's form, next. */
function Connect({ connects, provider, first }: { connects: Connects; provider: MessageProvider; first: boolean }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState('90');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const name = PROVIDERS[PROVIDER_ID[provider]];
  const close = () => {
    setOpen(false);
    setError('');
  };
  async function start(more: { backfillDays?: number } = {}) {
    setSaving(true);
    setError('');
    try {
      await connects.start({ provider: PROVIDER_ID[provider], ...more });
    } catch (e) {
      setError(reason(e));
      setSaving(false);
    }
  }
  if (provider === 'feed')
    return (
      <div className="row">
        <div className="grow">
          <small>The address of the site or its feed goes into a form of its own, since Canopy may call only the site you name there.</small>
          {error && <p role="alert">{error}</p>}
        </div>
        <wa-button appearance="outlined" size="small" disabled={saving} onClick={() => void start()}>
          {first ? 'Follow a feed' : 'Follow another feed'}
        </wa-button>
      </div>
    );
  if (!open)
    return (
      <div className="row">
        <wa-button appearance="outlined" size="small" onClick={() => setOpen(true)}>
          {first ? 'Connect ' + name : provider === 'github' ? 'Connect another GitHub token' : 'Connect another Slack account'}
        </wa-button>
      </div>
    );
  if (provider === 'github') return <GithubForm connects={connects} provider={PROVIDER_ID.github} onClose={close} />;
  return (
    <form
      className="connect"
      onSubmit={(e) => {
        e.preventDefault();
        void start({ backfillDays: Number(days) });
      }}
    >
      <ol>
        <li>
          At{' '}
          <a href="https://api.slack.com/apps" target="_blank" rel="noopener">
            api.slack.com/apps
          </a>
          , choose Create New App → From a manifest, pick your workspace, and paste this. It only asks to read.
          <pre className="manifest">{MANIFEST}</pre>
        </li>
        <li>
          Install it to your workspace, and invite it to the channels you want here (<code>/invite @Canopy</code>).
        </li>
        <li>
          Copy its Bot User OAuth Token (xoxb-…) for the form that comes next. To include your own direct messages and the
          private channels you are in, copy your User OAuth Token (xoxp-…) too; it is used for nothing else.
        </li>
      </ol>
      <wa-select label="Start from" value={days} disabled={saving} onChange={(e) => setDays(value(e))}>
        <wa-option value="30">The last month</wa-option>
        <wa-option value="90">The last three months</wa-option>
        <wa-option value="365">The last year</wa-option>
      </wa-select>
      {error && <p role="alert">{error}</p>}
      <div className="tools">
        <wa-button appearance="outlined" size="small" disabled={saving} onClick={close}>
          Cancel
        </wa-button>
        <wa-button variant="brand" size="small" type="submit" disabled={saving}>
          Continue
        </wa-button>
      </div>
    </form>
  );
}

/** The panels Connections draws (`connections/personal.ts`). */
export const GithubConnection = ({ active }: { active: boolean }) => <MessageAccounts provider="github" active={active} />;
export const SlackConnection = ({ active }: { active: boolean }) => <MessageAccounts provider="slack" active={active} />;
export const FeedConnection = ({ active }: { active: boolean }) => <MessageAccounts provider="feed" active={active} />;
