/**
 * Connecting a space, or a person's inbox, to somewhere else (`src/connects.ts`).
 *
 * The credential is typed into the platform's own form and never reaches Canopy. What Canopy keeps is
 * the request: which provider, how to bind it once it is stored, and how far that has come.
 */
import { z } from '@substrat-run/contracts';

/**
 *   form      the person has the platform's form open, or has not opened it yet
 *   binding   the platform is binding the stored credential to this scope
 *   code      the provider wants a code from the person first (`codeUrl` is its page)
 */
export const connectState = z.enum(['form', 'binding', 'code', 'done', 'failed', 'cancelled']);

/** What the person chose beside the credential. The provider's connector checks each one as it binds. */
export const connectOptions = z.object({
  folder: z.string().max(500).optional(),
  backup: z.array(z.string().max(500)).max(50).optional(),
  backfillFrom: z.string().max(40).optional(),
  repos: z.array(z.string().max(200)).max(50).optional(),
  /** The owner a token is for, as the person named it. */
  owner: z.string().max(100).optional(),
  /** When this token was given: a sync tries again what the last one was refused. */
  tokenAt: z.string().max(40).optional(),
});

export const startConnectInput = z.object({
  /** `files` for a space's own source, `messages` for a source in the caller's inbox. */
  kind: z.enum(['files', 'messages']),
  provider: z.string().regex(/^canopy\.[a-z0-9][a-z0-9-]*$/).max(80),
  label: z.string().trim().min(1).max(200),
  options: connectOptions.default({}),
  /** `form`: a new credential. `stored`: bind the one already stored again, with these options. */
  credential: z.enum(['form', 'stored']).default('form'),
  /** The same account again: the new credential replaces the stored one instead of standing beside it. */
  again: z.boolean().default(false),
  /** The message source `again` and `stored` are about. A space has one source, so `files` names none. */
  sourceId: z.string().max(64).optional(),
  /** What the platform keyed the stored connection on, for one made before Canopy kept it. */
  accountRef: z.string().min(1).max(256).optional(),
});

export const connectView = z.object({
  /** The platform's request for the form. */
  id: z.string(),
  kind: z.enum(['files', 'messages']),
  provider: z.string(),
  label: z.string(),
  state: connectState,
  /** Whether the platform's form is where this goes on. */
  form: z.boolean(),
  codeUrl: z.string().nullable(),
  error: z.string().nullable(),
  /** The message source it made or renewed. */
  sourceId: z.string().nullable(),
  createdAt: z.string(),
});
export type ConnectView = z.infer<typeof connectView>;

export const advanceConnectsOutput = z.object({
  connects: z.array(connectView),
  /** Providers something was just connected to: the worker starts their first sync. */
  connected: z.array(z.string()),
});
