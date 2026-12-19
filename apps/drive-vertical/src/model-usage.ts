/**
 * Hands a model call's usage line to the platform.
 *
 * The model host returns the line from every successful call but does not report it: only a scope
 * operation can raise the `model-usage` platform intent the ledger reads. So every place the worker
 * calls the host passes the line it got, unchanged, to `drive/record-model-usage` in the space the
 * call is charged to — right after the call, before the answer is read, so an answer that turns
 * out unusable (or a save that then fails) has still been reported. The operation keeps a line
 * once however often it is sent, so a retried step does not report a call twice.
 */
import type { ModelUsageLine } from '@substrat-run/contracts';

/** What it takes to report: a scope, as a person who may read the space the call is charged to. */
export interface UsageScope {
  invoke<T = unknown>(operation: string, input?: unknown): Promise<T>;
}

/** Tries at one report, and the waits between them (ms). The operation keeps a line once, so trying again is safe. */
export const REPORT_WAITS_MS: readonly number[] = [50, 250];

/**
 * Report one line, trying again if the scope is briefly unavailable, and never throwing.
 *
 * It must not throw: the callers are memoised job steps, and a step that throws after the model
 * answered is run again from the top, paying for the model again while the first line, held only in
 * memory, is lost. So a report that still fails is logged, line and all, and the work goes on.
 */
export async function reportUsage(
  scope: UsageScope,
  line: ModelUsageLine,
  waits: readonly number[] = REPORT_WAITS_MS,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await scope.invoke('drive/record-model-usage', { line });
      return;
    } catch (error) {
      if (attempt >= waits.length) {
        console.error('drive.model-usage.unreported', { error: error instanceof Error ? error.message : String(error), line });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}
