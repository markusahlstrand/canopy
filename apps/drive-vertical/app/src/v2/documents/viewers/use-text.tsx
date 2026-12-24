import { useEffect, useState, type ReactNode } from 'react';
import { fileBodyAsText } from '../../../api';
import { useActive } from '../../data';
import { Loading } from '../../ui';
import type { ViewerProps } from './types';

/** The file as text, once it is here. A version never changes, so it is read once. */
export function WithText({ file, space, children }: Pick<ViewerProps, 'file' | 'space'> & { children: (text: string) => ReactNode }) {
  const active = useActive();
  const [body, set] = useState<{ text: string; truncated: boolean }>();
  const [error, fail] = useState('');
  const [retry, again] = useState(0);
  useEffect(() => {
    if (!active || body) return;
    let live = true;
    fail('');
    void fileBodyAsText(file.id, file.versionId, space.site.slug).then(
      (value) => {
        if (live) set(value);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [active, file.id, file.versionId, space, retry]);
  if (error)
    return (
      <p role="alert">
        {error} <wa-button onClick={() => again(retry + 1)}>Retry</wa-button>
      </p>
    );
  if (!body) return <Loading>Loading preview…</Loading>;
  return (
    <>
      {body.truncated && <p>Preview truncated. Download for the full text.</p>}
      {children(body.text)}
    </>
  );
}
