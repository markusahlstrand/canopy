/**
 * Asks the browser to empty what it keeps of Canopy in its HTTP cache (#514): a file's bytes kept while
 * its person could open it. Said once something was found that they may no longer see. Never waited for,
 * and a browser that does not take the header keeps them, though it must ask the space before using them.
 */
export function forgetCached(): void {
  try {
    // boundary-lint-allow R14 — a host route that answers only with a header for the browser, not a model
    // operation, so the generated client has no call for it.
    void fetch('/api/forget-cached', { method: 'POST', headers: { 'x-canopy-forget': '1' } }).catch(() => {});
    // boundary-lint-end R14
  } catch {
    // No fetch here: nothing kept by one either.
  }
}
