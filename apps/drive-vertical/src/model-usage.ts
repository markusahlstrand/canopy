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

export async function reportUsage(scope: UsageScope, line: ModelUsageLine): Promise<void> {
  await scope.invoke('drive/record-model-usage', { line });
}
