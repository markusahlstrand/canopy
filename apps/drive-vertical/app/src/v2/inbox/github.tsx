import { useState } from 'react';
import { checkGithubAccount, type GithubAccount } from '../../api';
import type { Connects } from '../../connects';
import type { Space } from '../data';
import { reason } from './approvals';
import { count, day, EXPIRY_NOTICE_DAYS, GITHUB_REPO_LIMIT } from './inbox-state';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
/** GitHub is asked in a moment, not at once: how long until the answer is worth reading. */
export const GITHUB_ANSWERS_MS = 3_000;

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
      await new Promise((resolve) => setTimeout(resolve, GITHUB_ANSWERS_MS));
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
 * What a GitHub token has to be, to connect another owner or in place of the one `replaces` has. The
 * token goes into the platform's form, next. GitHub does not always say which owner a token is for, so
 * the person can: it is checked against what GitHub does say.
 */
export function GithubForm({ connects, provider, replaces, owner, onClose }: { connects: Connects; provider: string; replaces?: string; owner?: string; onClose: () => void }) {
  const [days, setDays] = useState('90');
  const [named, setNamed] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setSaving(true);
    setError('');
    try {
      await connects.start({ provider, ...(replaces ? { sourceId: replaces } : { backfillDays: Number(days) }), ...(named.trim() ? { owner: named.trim() } : {}) });
      onClose();
    } catch (e) {
      setError(reason(e));
      setSaving(false);
    }
  }
  return (
    <form
      className="connect"
      aria-label={replaces ? 'Replace token' : 'Connect GitHub'}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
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
      {!owner && (
        <wa-input
          label="Resource owner (optional)"
          hint="You or the organization, by name on GitHub. It helps when the token reads no private repositories yet."
          autocomplete="off"
          autocapitalize="off"
          value={named}
          disabled={saving}
          onInput={(e) => setNamed(value(e))}
        />
      )}
      {/* A renewal goes on from where the old token stopped, so there is nothing to choose. */}
      {!replaces && (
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
        <wa-button variant="brand" size="small" type="submit" disabled={saving}>
          Continue
        </wa-button>
      </div>
    </form>
  );
}

const TokenLink = () => (
  <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">
    fine-grained token
  </a>
);
