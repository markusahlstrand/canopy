import { readLocation, setAddress } from '../route';

/**
 * Which task the panel shows, as it is written in the address: only opaque ids. Opening one adds an entry,
 * so Back closes it; a document opened from it lies in front of it, and closing that one is back at the task.
 */
export type TaskTarget = { space: string; taskId: string };
const ID = 't',
  SPACE = 'ts';
const ARRIVED = 'taskPanel';

export function readTask(query: URLSearchParams): TaskTarget | null {
  const taskId = query.get(ID),
    space = query.get(SPACE);
  return taskId && space ? { space, taskId } : null;
}
export function withTask(href: string, target: TaskTarget | null): string {
  const url = new URL(href, 'http://canopy.invalid');
  for (const key of [ID, SPACE]) if (url.searchParams.has(key)) url.searchParams.delete(key);
  if (target) {
    url.searchParams.set(ID, target.taskId);
    url.searchParams.set(SPACE, target.space);
  }
  return url.pathname + url.search + url.hash;
}
export const taskKey = (t: TaskTarget) => t.space + ':' + t.taskId;

const here = () => location.pathname + location.search + location.hash;
/** Show a task beside the page. Another one that is open gives way to it. */
export function openTask(space: string, taskId: string) {
  const opened = !!readTask(readLocation().query);
  const next = withTask(here(), { space, taskId });
  if (next !== here()) setAddress(next, opened, opened ? history.state : { [ARRIVED]: true });
}
export function closeTask() {
  // An entry the panel made is stepped back out of, so Back is not left with a panel that is gone.
  if (history.state?.[ARRIVED]) history.back();
  else setAddress(withTask(here(), null), true);
}
