import { useEffect, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import { getInboxAssistants, setInboxAssistants, type InboxAssistants } from '../../api';
import { useActive } from '../data';
import { why } from '../settings/why';
import { Loading } from '../ui';

const CHOICES: { access: InboxAssistants; label: string; about: string }[] = [
  { access: 'off', label: 'Off', about: 'Your Inbox is closed to them.' },
  { access: 'read', label: 'Read', about: 'They can read and search your conversations, and change nothing.' },
  { access: 'act', label: 'Read and act', about: 'They can also mark conversations as done, put them away, and change what you see more of. You can undo all of it.' },
];

/** How the assistants a person has connected to Canopy reach their Inbox. Chosen here and nowhere else. */
export function Assistants() {
  const active = useActive();
  const [access, set] = useState<InboxAssistants>();
  const [next, expect] = useState<InboxAssistants>();
  const [error, fail] = useState('');
  const [said, say] = useState('');
  const saves = useRef(0);
  useEffect(() => {
    if (!active) return;
    let left = false;
    const began = saves.current;
    getInboxAssistants().then(
      // One begun before or during a save may be older than it.
      (now) => !left && began === saves.current && (set(now.access), fail('')),
      (e) => !left && fail(why(e)),
    );
    return () => void (left = true);
  }, [active]);
  const choose = async (wanted: InboxAssistants) => {
    saves.current++;
    expect(wanted);
    fail('');
    say('');
    try {
      const saved = await setInboxAssistants(wanted);
      saves.current++;
      set(saved.access);
      say('Saved.');
    } catch (e) {
      fail(why(e));
    } finally {
      expect(undefined);
    }
  };
  return (
    <section aria-labelledby="connections-assistants" className="inbox-assistants">
      <h2 id="connections-assistants">
        <Bot size={19} aria-hidden /> Assistants and your Inbox
      </h2>
      <p className="muted">
        What an assistant you have connected to Canopy may do in your Inbox. An assistant that can also browse or send mail can be fooled by what it reads here.
      </p>
      <div className="panel">
        {access ? (
          <fieldset disabled={!!next} aria-labelledby="connections-assistants">
            {CHOICES.map((c) => (
              <label key={c.access}>
                <input type="radio" name="inbox-assistants" checked={(next ?? access) === c.access} onChange={() => void choose(c.access)} aria-labelledby={'inbox-assistants-name-' + c.access} aria-describedby={'inbox-assistants-' + c.access} />
                <span>
                  <span id={'inbox-assistants-name-' + c.access}>{c.label}</span>
                  <small id={'inbox-assistants-' + c.access}>{c.about}</small>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          !error && (
            <Loading as="rows" rows={3}>
              Looking up what you chose…
            </Loading>
          )
        )}
        <p role="status">{said}</p>
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}
