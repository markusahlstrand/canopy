import { Attention } from './attention';
import type { SectionProps } from '../data';
import { Corrections } from '../memory/corrections';
import { Decisions } from './decisions';
import { Messages } from './messages';
export default function Inbox({ visible }: SectionProps) {
  return (
    <>
      <p className="muted">
        Canopy stores forwarded mail as files. There’s no connected mailbox or mail list here yet.{' '}
        <a href="/">Browse files in v1</a>
      </p>
      <Corrections>
        <Decisions visible={visible} addressReview />
      </Corrections>
      <Messages />
      <Attention visible={visible} />
    </>
  );
}
