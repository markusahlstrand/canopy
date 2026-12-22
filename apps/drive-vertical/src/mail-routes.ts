import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { mailInAllowEntry, type MailInAddress, type ScopeId, type TenantId } from '@substrat-run/contracts';
import type { ScopeStub } from '@substrat-run/kernel';
import { mailInAddress, MailInAddressError } from '@substrat-run/vertical-host';

export interface MailRelay { controlPlaneUrl: string; tenantId: TenantId; scopeId: ScopeId; fetchImpl?: typeof fetch }

/** What settings shows: the address (when there is one) beside what the drive itself filed. */
export interface SpaceMail {
  address: MailInAddress | null; connected: boolean; messages: number; lastReceivedAt: string | null;
  /** A change is still with the platform; `error` is why the last one came to nothing. */
  pending: boolean; error: string | null;
}

type MailAccess = Omit<SpaceMail, 'address'> & { principal: string };
/** How long a change waits for the platform before the page is told it is still under way. */
const SETTLE_TRIES = 16, SETTLE_WAIT_MS = 500;

const changeInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('request'), allowlist: z.array(mailInAllowEntry).max(20).optional() }),
  z.object({ action: z.literal('rotate'), allowlist: z.array(mailInAllowEntry).max(20).optional() }),
  z.object({ action: z.literal('revoke') }),
]);

/**
 * "Email to this space" (#357): the address the platform's mail-in gives a space (substrat#2611).
 *
 * `drive/mail-access` decides (it checks `drive:manage`). A change is the drive's own request to the
 * platform (`drive/change-mail-address`); the address itself is only ever read here, from the
 * platform, because whoever holds it can send mail into the space.
 * Mail then lands through `drive/receive-mail` as the address's own connection, never as a person.
 */
export function mountMail<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<{ scope: ScopeStub; relay: () => MailRelay }>, { waitMs = SETTLE_WAIT_MS } = {}) {
  const answer = async (relay: MailRelay, { principal: _, ...drive }: MailAccess): Promise<SpaceMail> =>
    ({ address: await relayed(() => mailInAddress({ ...relay, action: 'get' })), ...drive });
  app.get('/api/mail', async (c) => {
    const { scope, relay } = await resolve(c);
    return c.json(await answer(relay(), await scope.invoke<MailAccess>('drive/mail-access')));
  });

  app.post('/api/mail', async (c) => {
    const { scope, relay } = await resolve(c);
    const input = changeInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HTTPException(400, { message: 'An allowlist entry is an address, or @domain for anyone there (at most 20).' });
    const { connected } = await scope.invoke<MailAccess>('drive/mail-access');
    // A connected space mirrors its source's folders; mail filed here would sit outside it.
    if (connected && input.data.action !== 'revoke') {
      throw new HTTPException(409, { message: 'This space mirrors a connected source, so it has no folders of its own to file mail into.' });
    }
    const access = relay();
    await scope.invoke('drive/change-mail-address', input.data);
    let now = await scope.invoke<MailAccess>('drive/mail-access');
    for (let i = 0; now.pending && i < SETTLE_TRIES; i++) {
      await new Promise((done) => setTimeout(done, waitMs));
      now = await scope.invoke<MailAccess>('drive/mail-access');
    }
    if (now.error) throw new HTTPException(409, { message: now.error });
    return c.json(await answer(access, now));
  });
}

const USER_REFUSALS = [400, 403, 404, 409, 422];

async function relayed<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    // An unreachable platform (a fetch TypeError) or an answer that doesn't parse is the platform's
    // failure too, so it reads as one rather than as this worker's opaque 500.
    if (!(error instanceof MailInAddressError)) {
      throw new HTTPException(502, { message: `Could not reach the platform's mail service: ${error instanceof Error ? error.message : String(error)}` });
    }
    // A refusal is the user's to read (a preview cannot have an address, an allowlist too long);
    // anything else, including the platform rejecting this worker's credentials or rate-limiting
    // it, is the platform's, and says so. Never a 404: to settings that means this worker has no
    // mail routes, and it hides the panel, so the platform's own 404 has to stay visible.
    if (USER_REFUSALS.includes(error.status)) throw new HTTPException(409, { message: error.message.replace(/^.*?\(\d+\): /, '') });
    throw new HTTPException(502, { message: `Could not reach the platform's mail service: ${error.message}` });
  }
}
