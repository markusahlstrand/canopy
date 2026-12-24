import { Attention } from './attention';
import type { SectionProps } from '../data';
import { Corrections } from '../memory/corrections';
import { Decisions } from './decisions';
import { Messages } from './messages';
import { useRoute } from '../route';
export default function Inbox({ visible }: SectionProps) {
  // A flow's page links here with its id, to show only what it waits on.
  const flow = useRoute().query.get('flow') || undefined;
  return (
    <>
      <p className="muted">
        Canopy stores forwarded mail as files. There’s no connected mailbox or mail list here yet.{' '}
        <a href="/v1">Browse files in v1</a>
      </p>
      <Corrections>
        <Decisions visible={visible} addressReview flow={flow} />
      </Corrections>
      <Messages />
      <Attention visible={visible} />
    </>
  );
}
