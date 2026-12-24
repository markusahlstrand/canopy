import { ApiError } from '../../api';

/** What went wrong, in words for the person. */
export function why(error: unknown) {
  if (!(error instanceof ApiError)) return error instanceof Error && error.message ? error.message : 'Could not reach Canopy. Try again.';
  if (error.status === 401) return 'You are signed out of Canopy. Sign in again in another tab, then try again here.';
  return error.message || 'Something went wrong. Try again.';
}
