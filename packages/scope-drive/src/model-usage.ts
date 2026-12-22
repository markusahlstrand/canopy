/**
 * The scope side of model usage: the platform's ledger only hears of a model call when the scope
 * raises a `model-usage` platform intent carrying the line the model host returned. The host does
 * not do it by itself, so the worker hands every line it gets to `drive/record-model-usage`.
 *
 * **Why a table in front of the intent.** A scope holds at most `MAX_PENDING_PLATFORM_REQUESTS`
 * pending intents, and the platform drains them on its own sweep. A batch of uploads asks the
 * model once per file, so raising one intent per call would hit the cap and fail the next call
 * (and, in a job, retry the model). The line is stored first, and as many are raised as there is
 * room for, always leaving some for the intents a person's own actions raise (a new space, an
 * archive). What does not fit goes with the next report, or with the sweeper's `drive/release-model-usage`,
 * once the drain has made room, so the end of a burst is raised though the space goes quiet.
 *
 * The line is the key. A retried report finds its row and does nothing; two calls differ in at
 * least `at`, `elapsedMs` or their counts.
 */
import { MODEL_USAGE_KIND, MAX_PENDING_PLATFORM_REQUESTS, modelUsageLine, substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { DRIVE_PERM } from './manifest.js';
import type { driveOperations } from '../spec/model.js';
import { driveCheck } from './access.js';

/** Pending model-usage intents this scope may hold: the rest of the cap is for the actions people take. */
export const MODEL_USAGE_PENDING_MAX = MAX_PENDING_PLATFORM_REQUESTS - 8;

type Ops = typeof driveOperations;

/** Raise intents for lines still waiting, oldest first, as far as the room allows. Returns how many. */
function raiseWaiting(ctx: OperationContext): number {
  const pending = ctx.platformRequests({ kind: MODEL_USAGE_KIND, status: 'pending', limit: MAX_PENDING_PLATFORM_REQUESTS }).length;
  const room = Math.min(MODEL_USAGE_PENDING_MAX - pending, MAX_PENDING_PLATFORM_REQUESTS - ctx.platformRequests({ status: 'pending', limit: MAX_PENDING_PLATFORM_REQUESTS }).length);
  if (room <= 0) return 0;
  const waiting = ctx.sql.query<{ line_json: string }>(
    'SELECT line_json FROM drive_model_usage WHERE intent_id IS NULL ORDER BY queued_at, line_json LIMIT ?', [room],
  );
  for (const row of waiting) {
    // Parsed again so the payload is the line the host made, not a string we trust.
    const id = ctx.requestPlatform({ kind: MODEL_USAGE_KIND, payload: modelUsageLine.parse(JSON.parse(row.line_json)) });
    ctx.sql.exec('UPDATE drive_model_usage SET intent_id = ? WHERE line_json = ?', [id, row.line_json]);
  }
  return waiting.length;
}

export const modelUsageHandlers = {
  'drive/record-model-usage': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const line = modelUsageLine.parse(input.line);
    // Refused here, with the reason, rather than by the platform's drain after the fact.
    if (line.attribution.tenant !== ctx.tenantId || line.attribution.scope !== ctx.scopeId) {
      throw substratError('validation_failed', 'this usage line names another tenant or space');
    }
    const key = JSON.stringify(line);
    const known = ctx.sql.query<{ intent_id: string | null }>('SELECT intent_id FROM drive_model_usage WHERE line_json = ?', [key])[0];
    if (!known) ctx.sql.exec('INSERT INTO drive_model_usage (line_json, intent_id, queued_at) VALUES (?, NULL, ?)', [key, ctx.now()]);
    // A row seen before is still raised when it is waiting: this is also how an earlier burst drains.
    raiseWaiting(ctx);
    return { recorded: !known };
  },
  'drive/release-model-usage': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    const raised = raiseWaiting(ctx);
    const waiting = ctx.sql.query<{ n: number }>('SELECT COUNT(*) AS n FROM drive_model_usage WHERE intent_id IS NULL')[0]?.n ?? 0;
    return { raised, waiting };
  },
} satisfies {
  [K in 'drive/record-model-usage' | 'drive/release-model-usage']: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
