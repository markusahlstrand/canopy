import '@substrat-run/elements/assistant';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type HTMLAttributes, type Ref, type RefObject } from 'react';
import type { AssistantLabels, SubAssistant } from '@substrat-run/elements/assistant';
import type { AssistantCitation, AssistantModel } from '@substrat-run/elements/assistant-model';
import { MAX_QUESTION_CHARS } from '../../../../src/assistant-contract';
import { newConversation, sourceHref } from './ask';

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'sub-assistant': HTMLAttributes<SubAssistant> & {
        ref?: Ref<SubAssistant>;
        model?: AssistantModel;
        labels?: Partial<AssistantLabels>;
        label?: string;
        placeholder?: string;
        'max-length'?: number;
      };
    }
  }
}
const steps: Record<string, [running: string, done: string, failed: string]> = {
  search_documents: ['Searching your documents…', 'Searched your documents', 'Could not search your documents'],
  read_document: ['Reading a document…', 'Read a document', 'Could not read a document'],
};
const labels: Partial<AssistantLabels> = {
  conversation: 'Conversation with Canopy',
  assistant: 'Canopy',
  input: 'Ask a question',
  working: 'Looking through your documents…',
  tool: (name, status) => steps[name]?.[status === 'running' ? 0 : status === 'done' ? 1 : 2] ?? name.replace(/_/g, ' '),
};

type Props = {
  /** Kept by the palette, so closing it keeps the conversation and an answer on its way. */
  conversation: RefObject<AssistantModel | null>;
  /** Typed in search: it starts a conversation of its own. */
  question: string | null;
  onAsked: () => void;
  /** The names of the spaces the answers draw on. */
  spaces: string[];
  /** Opens a source, or answers false to leave the click to the link. */
  onSource: (href: string) => boolean;
};
/**
 * Ask Canopy: `<sub-assistant>` over the assistant v1 has. It answers from documents only, in every
 * space the person can read, and it cannot change anything.
 */
export default function AskPanel({ conversation, question, onAsked, spaces, onSource }: Props) {
  const element = useRef<SubAssistant>(null);
  const [model, setModel] = useState(() => (conversation.current ??= newConversation()));
  const start = () => {
    conversation.current?.stop();
    const next = (conversation.current = newConversation());
    setModel(next);
    return next;
  };
  useEffect(() => {
    if (question === null) return;
    (model.snapshot.turns.length ? start() : model).send(question);
    onAsked();
  }, [question]);
  useEffect(() => element.current?.focus(), [model]);
  useSyncExternalStore(
    useCallback((notify: () => void) => model.subscribe(notify), [model]),
    () => model.snapshot,
  );
  const open = useRef(onSource);
  open.current = onSource;
  useEffect(() => {
    const el = element.current!;
    const onSource = (e: Event) => {
      const href = sourceHref((e as CustomEvent<{ citation: AssistantCitation }>).detail.citation.ref);
      if (href && open.current(href)) e.preventDefault();
    };
    el.addEventListener('sub-assistant-source', onSource);
    return () => el.removeEventListener('sub-assistant-source', onSource);
  }, []);
  return (
    <>
      <sub-assistant
        ref={element}
        model={model}
        labels={labels}
        label="Conversation with Canopy"
        placeholder={model.snapshot.turns.length ? 'Ask a follow-up' : 'When does the lease end?'}
        max-length={MAX_QUESTION_CHARS}
      >
        <p slot="empty">
          Ask about anything in your documents. Canopy reads the ones it needs, answers, and links what it read.
        </p>
      </sub-assistant>
      <div className="palette-foot">
        <span>
          Uses documents in {new Intl.ListFormat('en').format(spaces)}. AI can be wrong, so check what matters.
        </span>
        {model.snapshot.turns.length > 0 && (
          <button type="button" onClick={start}>
            New conversation
          </button>
        )}
      </div>
    </>
  );
}
