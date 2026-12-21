import { ChevronRight } from 'lucide-react';
import { sourceLabel } from '../../source-notes';
import { useSources, type Space } from '../data';
import { navigate } from '../route';
import { Empty, Pending } from '../ui';
import { looksOf } from './space-changes';
import { CreateSpace } from './create-space';
import { SpaceIcon } from './space-icon';

export const spaceHref = (slug: string) => '/v2/settings/spaces/' + encodeURIComponent(slug);

type Read = ReturnType<typeof useSources>[number];
/** What needs someone first, then the rest in the sidebar's order. */
const rank = ({ data, error }: Read) => (data?.source && data.signIn ? 0 : error ? 1 : data?.refused?.length ? 2 : 3);
function needs({ data, error }: Read) {
  if (data?.source && data.signIn) return 'Needs a new sign-in';
  if (error) return 'Could not check its files';
  return data?.refused?.length ? 'Some files were not updated' : null;
}

/** Every space in one line each; a space's page has the rest. */
export default function Spaces({ visible }: { visible: Space[] }) {
  const sources = useSources(visible);
  return (
    <section aria-label="Spaces">
      <CreateSpace />
      <Pending of={sources} empty={sources.every((s) => !s.data)} as="rows" rows={Math.min(visible.length, 4)}>
        Loading your spaces…
      </Pending>
      <ul className="panel space-list">
        {[...sources]
          .sort((a, b) => rank(a) - rank(b))
          .map((read) => {
            const { space, data } = read;
            const looks = looksOf(space.site);
            const warning = needs(read);
            return (
              <li key={space.site.slug}>
                <a
                  className="row"
                  href={spaceHref(space.site.slug)}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    navigate(e.currentTarget.href);
                  }}
                >
                  <SpaceIcon icon={looks.icon} color={looks.color} />
                  <span className="grow">
                    <strong>{space.site.name}</strong>
                    {data && <small>{data.source ? sourceLabel(data.source.provider) : 'Files are kept in Canopy'}</small>}
                  </span>
                  {warning && <wa-badge variant="warning">{warning}</wa-badge>}
                  <ChevronRight size={18} aria-hidden />
                </a>
              </li>
            );
          })}
        {!visible.length && (
          <li>
            <Empty>No spaces in this view.</Empty>
          </li>
        )}
      </ul>
    </section>
  );
}
