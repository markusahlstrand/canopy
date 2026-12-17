import { connectionProbe, type ConnectionProbe } from '@substrat-run/contracts';
import type { FetchLike } from '@substrat-run/kernel';
import { createSlackClient, SlackError, type SlackAuth } from './client.js';

/** What a connect learns from Slack: the workspace, and the person when a user token is given. */
export interface SlackWho { team: SlackAuth; person: SlackAuth | null }

/**
 * Who the tokens are. The bot token names the workspace (the connection's account); the user token,
 * when given, names the person and must be from the same workspace. Only Slack's refusal is a verdict
 * on the tokens; an outage says nothing either way.
 */
export async function whoIsSlack(raw: Readonly<Record<string, string>>, options: { fetch: FetchLike; apiBase?: string }): Promise<SlackWho | { refused: string } | { unreachable: string }> {
  const botToken = raw.botToken?.trim(), userToken = raw.userToken?.trim();
  if (!botToken?.startsWith('xoxb-')) return { refused: 'Paste the app\u2019s bot token (it starts with xoxb-).' };
  if (userToken && !userToken.startsWith('xoxp-')) return { refused: 'The user token starts with xoxp-.' };
  const budget = { left: 2 };
  try {
    const team = await createSlackClient({ token: botToken, ...options, budget }).authTest();
    if (!team.bot_id) return { refused: 'That token is not a bot token.' };
    const person = userToken ? await createSlackClient({ token: userToken, ...options, budget }).authTest() : null;
    if (person && person.team_id !== team.team_id) return { refused: 'The user token is from another Slack workspace than the bot token.' };
    if (person?.bot_id) return { refused: 'The user token is a bot token.' };
    return { team, person };
  } catch (e) {
    if (e instanceof SlackError && e.refused) return { refused: 'Slack refused this token.' };
    return { unreachable: (e instanceof Error ? e.message : String(e)).slice(0, 600) };
  }
}

export async function probeSlackTokens(raw: Readonly<Record<string, string>>, options: { fetch: FetchLike; apiBase?: string }): Promise<ConnectionProbe> {
  const who = await whoIsSlack(raw, options);
  if ('refused' in who) return probeOf({ ok: false, refused: true, error: who.refused });
  if ('unreachable' in who) return probeOf({ ok: false, error: who.unreachable });
  return probeOf({
    ok: true,
    accountRef: who.team.team_id,
    accountLabel: who.team.team.slice(0, 200),
    facts: [
      { label: 'Workspace', value: who.team.team.slice(0, 200) },
      { label: 'Direct messages', value: who.person ? 'Included' : 'Not included' },
    ],
  });
}

function probeOf(p: Partial<ConnectionProbe> & { ok: boolean }): ConnectionProbe {
  return connectionProbe.parse({ refused: false, accountRef: null, accountLabel: null, facts: [], error: null, ...p });
}
