import { useState } from 'react';
import { checkGithubAccount, connectGithub, type GithubAccount, type GithubAnswers, type GithubAsk } from '../../api';
import type { Space } from '../data';
import { reason } from './approvals';
import { count, day, EXPIRY_NOTICE_DAYS, GITHUB_REPO_LIMIT } from './inbox-state';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const OTHER = 'other:';

/** Whether a row needs its person: its Replace token button stands out then. */
export const needsToken = (github: GithubAccount | undefined) =>
  !!github && (github.refused || !!github.otherOwner || daysLeft(github) <= EXPIRY_NOTICE_DAYS);
const daysLeft = (github: GithubAccount) => (github.expiresAt ? Math.ceil((Date.parse(github.expiresAt) - Date.now()) / 86_400_000) : Infinity);

/** What a GitHub token is for, in the row's small print. */
export function githubFacts(github: GithubAccount | undefined, repos: number): string {
  const owner = !github ? '' : github.owner === 'all' ? 'Every owner you can reach · ' : github.owner ? `Owner ${github.owner}${github.ownerStated ? ' (as you said)' : ''} · ` : '';
  const expires = github?.expiresAt && daysLeft(github) > 0 ? ' · token expires ' + day(github.expiresAt) : '';
  return owner + 'reads ' + count(repos, 'repository') + expires;
}

/** What its person should know or do about a GitHub connection: a refused or expiring token, the limits it meets. */
export function GithubNotices({ space, github, repos, landed }: { space: Space; github: GithubAccount; repos: number; landed: boolean }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const left = daysLeft(github);
  const owner = github.owner && github.owner !== 'all' ? github.owner : null;
  async function check() {
    setChecking(true);
    setError('');
    try {
      await checkGithubAccount(github.sourceId);
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    } finally {
      setChecking(false);
    }
  }
  return (
    <>
      {github.refused || left <= 0 ? (
        <wa-callout variant="danger" size="small" role="alert">
          {left <= 0 && github.expiresAt
            ? `This token expired on ${day(github.expiresAt)}.`
            : 'GitHub refuses this token: it has expired or was revoked.'}{' '}
          What was copied stays, and nothing new arrives until you replace it.
        </wa-callout>
      ) : github.otherOwner ? (
        <wa-callout variant="danger" size="small" role="alert">
          GitHub shows this token is for {github.otherOwner}, not {owner}, so nothing is read with it. Replace it with a token
          for {owner}, or disconnect it and connect it again for {github.otherOwner}.
        </wa-callout>
      ) : (
        left <= EXPIRY_NOTICE_DAYS && (
          <wa-callout variant="warning" size="small" role="status">
            This token expires {left === 1 ? 'within a day' : `in ${left} days`}, on {day(github.expiresAt!)}. Make a new one with
            the same settings and replace it here: nothing is read again from the start.
          </wa-callout>
        )
      )}
      {!repos && landed && !github.refused && !github.otherOwner && (
        <wa-callout variant="neutral" size="small" role="status">
          This token reads no repositories yet. If {owner ?? 'an organization'} has to approve it, Canopy starts once they have.{' '}
          <wa-button appearance="plain" size="small" disabled={checking} onClick={check}>
            Check again
          </wa-button>
        </wa-callout>
      )}
      {repos >= GITHUB_REPO_LIMIT && (
        <wa-callout variant="neutral" size="small" role="status">
          Canopy reads up to {GITHUB_REPO_LIMIT} repositories per token, the ones pushed to most recently, and this token has
          reached that. To decide which, make a token for only the repositories you want here.
        </wa-callout>
      )}
      {error && <div role="alert">{error}</div>}
    </>
  );
}

/**
 * Paste a GitHub token: to connect another owner, or in place of `replaces`. GitHub does not always
 * say which owner a token is for; then, and before anything that works would be replaced on a guess,
 * the person is asked, and nothing is stored until they answer.
 */
export function GithubForm({ space, replaces, owner, onClose }: { space: Space; replaces?: string; owner?: string; onClose: () => void }) {
  const [token, setToken] = useState('');
  const [days, setDays] = useState('90');
  const [answers, setAnswers] = useState<GithubAnswers>({});
  const [ask, setAsk] = useState<GithubAsk | null>(null);
  const [choice, setChoice] = useState('');
  const [named, setNamed] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit(more: GithubAnswers = {}) {
    const next = { ...answers, ...more };
    setAnswers(next);
    setSaving(true);
    setError('');
    try {
      const answer = await connectGithub({ token: token.trim(), ...(replaces ? { replaces } : { backfillDays: Number(days) }), ...next });
      if ('ask' in answer) {
        setAsk(answer);
        if (answer.ask === 'owner') setChoice(answer.expected ?? '');
        return;
      }
      onClose();
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    } finally {
      setSaving(false);
    }
  }
  const picked = choice === OTHER ? named.trim() : choice;
  const ready = token.trim().length >= 20 && (ask?.ask !== 'owner' || !!picked);
  const choosing = ask && ask.ask !== 'owner' ? ask : null;
  return (
    <form
      className="connect"
      aria-label={replaces ? 'Replace token' : 'Connect GitHub'}
      onSubmit={(e) => {
        e.preventDefault();
        submit(ask?.ask === 'owner' ? { owner: picked } : {});
      }}
    >
      <p>
        {replaces ? (
          <>
            Make a new{' '}
            <TokenLink />
            {owner ? ` for ${owner}` : ' for the same owner'}. Its conversations stay, and reading goes on from where it stopped.
          </>
        ) : (
          <>
            Make a <TokenLink /> for each owner: one for yourself, and one for every organization whose repositories you want
            here. A token covers one owner only.
          </>
        )}
      </p>
      <ol>
        <li>
          <strong>Resource owner:</strong> {owner ?? 'you, or the organization'}.
        </li>
        <li>
          <strong>Repository access:</strong> Only select repositories, and choose the ones you want here.
        </li>
        <li>
          <strong>Repository permissions:</strong> Issues, Pull requests and Discussions, each Read-only. GitHub adds Metadata
          by itself.
        </li>
      </ol>
      <p className="hint">
        An organization may have to approve the token first; until then it reads none of its private repositories.
      </p>
      <p className="hint">
        A classic token also works, for every owner at once, but it grants write access too. A fine-grained one set up as above can
        only read.
      </p>
      <wa-input
        type="password"
        label="GitHub token"
        autocomplete="off"
        value={token}
        disabled={saving}
        onInput={(e) => {
          setToken(value(e));
          // Another token: what was asked and answered was about the last one.
          setAsk(null);
          setAnswers({});
          setError('');
        }}
      />
      {ask?.ask === 'owner' && (
        <div className="ask" role="group" aria-label="Which owner is it for?">
          <p>
            GitHub does not say which owner this token is for:{' '}
            {ask.reads === 'nothing'
              ? 'it reads no repositories yet, perhaps because the owner still has to approve it.'
              : 'it shows only public repositories, which every token can read.'}{' '}
            Choose the resource owner you made it for.
          </p>
          <wa-select label="Resource owner" value={choice} disabled={saving} onChange={(e) => setChoice(value(e))}>
            {ask.owners.map((o) => (
              <wa-option key={o} value={o}>
                {o}
              </wa-option>
            ))}
            <wa-option value={OTHER}>Another owner…</wa-option>
          </wa-select>
          {choice === OTHER && (
            <wa-input label="Owner's name on GitHub" autocomplete="off" value={named} disabled={saving} onInput={(e) => setNamed(value(e))} />
          )}
        </div>
      )}
      {choosing && (
        <div className="ask" role="group" aria-label="Replace the token?">
          <p>
            {choosing.ask === 'earlier'
              ? `You connected ${choosing.label} before Canopy noted which owner a token is for, and GitHub no longer says. Is this its new token, or one for another owner? The new one is for ${choosing.owner}.`
              : `Use this token for ${choosing.owner} in place of the one ${choosing.label} has now?`}
          </p>
          <div className="tools">
            {choosing.ask === 'earlier' && (
              <wa-button appearance="outlined" size="small" disabled={saving} onClick={() => submit({ separate: true })}>
                It is for another owner
              </wa-button>
            )}
            <wa-button variant="brand" size="small" disabled={saving} onClick={() => submit({ replaces: choosing.sourceId, confirmed: true })}>
              Replace its token
            </wa-button>
          </div>
        </div>
      )}
      {/* A renewal goes on from where the old token stopped, so there is nothing to choose. */}
      {!replaces && choosing?.ask !== 'replace' && (
        <wa-select label="Start from" value={days} disabled={saving} onChange={(e) => setDays(value(e))}>
          <wa-option value="30">The last month</wa-option>
          <wa-option value="90">The last three months</wa-option>
          <wa-option value="365">The last year</wa-option>
        </wa-select>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="tools">
        <wa-button appearance="outlined" size="small" disabled={saving} onClick={onClose}>
          Cancel
        </wa-button>
        {!choosing && (
          <wa-button variant="brand" size="small" type="submit" disabled={saving || !ready}>
            {replaces ? 'Replace token' : 'Connect GitHub'}
          </wa-button>
        )}
      </div>
    </form>
  );
}

const TokenLink = () => (
  <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">
    fine-grained token
  </a>
);
