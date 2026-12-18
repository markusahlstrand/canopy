/**
 * What a GitHub token is told to be for, and when Canopy must ask instead. Every token, owner and
 * repository here is invented.
 */
import { describe, expect, it } from 'vitest';
import { describeGithubToken, findGithubOwner, sameCoverage, tokenExpiry } from '../src/index.js';
import { API, FakeGithub, MAYA, ownerId, type FakeToken } from './fake-github.js';

const TOKEN = 'github_pat_synthetic_owner_0000000';
function github(token: FakeToken) {
  const gh = new FakeGithub();
  gh.repo('garden', { full_name: 'example-garden/beds' });
  gh.repo('club', { full_name: 'example-club/notes' });
  gh.repo('open', { full_name: 'example-club/open', private: false, visibility: 'public' });
  gh.tokens.set(TOKEN, token);
  return gh;
}
const described = async (token: FakeToken, raw = TOKEN) => {
  const answer = await describeGithubToken(raw, { fetch: github(token).fetch as never, apiBase: API });
  if (!answer.ok) throw new Error(answer.error);
  return answer.facts;
};

describe('which owner a token is for', () => {
  it('is the one owner whose private repositories it reads, whatever public ones it lists', async () => {
    const facts = await described({ owner: 'example-garden' });
    expect(facts.user).toEqual({ id: String(MAYA.id), login: MAYA.login });
    expect(facts.owners.map((o) => [o.login, o.repos, o.private])).toEqual([['example-club', 1, 0], ['example-garden', 1, 1]]);
    expect(facts.coverage).toEqual({ id: String(ownerId('example-garden')), login: 'example-garden' });
  });

  it('is not guessed from public repositories, nor from a token that lists nothing', async () => {
    expect((await described({ owner: 'example-club', repos: ['example-club/open'] })).coverage).toBeNull();
    const pending = await described({ owner: 'example-garden', pending: true });
    expect(pending).toMatchObject({ coverage: null, owners: [] });
  });

  it('is not guessed when private repositories of two owners are listed', async () => {
    expect((await described({})).coverage).toBeNull();
  });

  it('is every owner for a classic token', async () => {
    const gh = github({});
    gh.tokens.set('ghp_synthetic_classic_00000000000', {});
    const answer = await describeGithubToken('ghp_synthetic_classic_00000000000', { fetch: gh.fetch as never, apiBase: API });
    expect(answer).toMatchObject({ ok: true, facts: { coverage: 'all' } });
  });

  it('tells coverage apart, and never takes the unknown for a match', () => {
    const garden = { id: '1', login: 'a' };
    expect(sameCoverage(garden, { id: '1', login: 'renamed' })).toBe(true);
    expect(sameCoverage(garden, { id: '2', login: 'a' })).toBe(false);
    expect(sameCoverage(garden, 'all')).toBe(false);
    expect(sameCoverage('all', 'all')).toBe(true);
    expect(sameCoverage(null, null)).toBe(false);
  });

  it('finds an owner the person names, and says when there is none', async () => {
    const fetch = github({}).fetch as never;
    expect(await findGithubOwner(TOKEN, 'Example-Garden', { fetch, apiBase: API })).toEqual({ id: String(ownerId('example-garden')), login: 'example-garden' });
    expect(await findGithubOwner(TOKEN, 'nobody-here', { fetch, apiBase: API })).toBeNull();
  });
});

describe('when a token expires, and whether GitHub takes it', () => {
  it('reads GitHub\'s header, in UTC or with an offset, and nothing it does not know', async () => {
    expect(tokenExpiry('2026-12-30 10:00:00 UTC')).toBe('2026-12-30T10:00:00.000Z');
    expect(tokenExpiry('2026-12-30 10:00:00 +0100')).toBe('2026-12-30T09:00:00.000Z');
    for (const other of [null, undefined, '', 'never', '30/12/2026']) expect(tokenExpiry(other)).toBeNull();
    expect((await described({ owner: 'example-garden', expires: '2026-12-30 10:00:00 UTC' })).expiresAt).toBe('2026-12-30T10:00:00.000Z');
    expect((await described({ owner: 'example-garden' })).expiresAt).toBeNull();
  });

  it('tells a refused token from a GitHub that cannot be reached, without repeating the token', async () => {
    const refused = await describeGithubToken(TOKEN, { fetch: github({ refused: true }).fetch as never, apiBase: API });
    expect(refused).toEqual({ ok: false, refused: true, error: 'GitHub refused this token.' });
    const down = await describeGithubToken(TOKEN, { fetch: (async () => { throw new Error('network'); }) as never, apiBase: API });
    expect(down).toMatchObject({ ok: false, refused: false });
    expect(JSON.stringify([refused, down])).not.toContain(TOKEN);
  });
});
