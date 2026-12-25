/** Elements' own tags, for React: Web Awesome's come with `@substrat-run/elements/jsx`. */
import type { DetailedHTMLProps, HTMLAttributes } from 'react';
import type { SubEntityTable } from '@substrat-run/elements/entity-table';
import type { SubKanban } from '@substrat-run/elements/kanban';
import type { Session } from '@substrat-run/elements/session';
import type { SubUserMenu } from '@substrat-run/elements/user-menu';

type SubUserMenuProps = DetailedHTMLProps<HTMLAttributes<SubUserMenu>, SubUserMenu> & {
  'session-url'?: string;
  session?: Session | null;
  show?: 'avatar' | 'name' | 'email';
  placement?: SubUserMenu['placement'];
  hideSwitchUser?: boolean;
};
type SubEntityTableProps = DetailedHTMLProps<HTMLAttributes<SubEntityTable>, SubEntityTable> & {
  label?: string;
  empty?: string;
  selectable?: boolean;
  paging?: 'pages' | 'more' | 'scroll';
  'row-select'?: boolean;
  'row-open'?: boolean;
  'row-click'?: boolean;
  'row-draggable'?: boolean;
};

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'sub-entity-table': SubEntityTableProps;
      'sub-kanban': DetailedHTMLProps<HTMLAttributes<SubKanban>, SubKanban> & { label?: string; sortable?: 'false'; class?: string };
      'sub-user-menu': SubUserMenuProps;
    }
  }
}
