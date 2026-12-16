import { Attention } from './attention';
import type { SectionProps } from '../data';
import { Decisions } from './decisions';
export default function Inbox({ visible }: SectionProps) {
  return (
    <>
      <p className="muted">
        Canopy stores forwarded mail as files. There’s no connected mailbox or mail list here yet.{' '}
        <a href="/">Browse files in v1</a>
      </p>
      <Decisions visible={visible} />
      <Attention visible={visible} />
    </>
  );
}
