import { useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import {
  filterMentions,
  insertMention,
  mentionAt,
  type MentionPerson,
  type MentionState,
} from './mentionMenu';

/** The @mention menu state and keyboard rules shared by both composers. */
export function useMentionBox({
  people,
  textareaRef,
  value,
  setValue,
  onPicked,
}: {
  people: MentionPerson[];
  textareaRef: RefObject<HTMLTextAreaElement>;
  value: string;
  setValue: (next: string) => void;
  onPicked?: () => void;
}) {
  const [mention, setMention] = useState<MentionState>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const suggestions = useMemo(
    () => (mention ? filterMentions(people, mention.query) : []),
    [mention, people],
  );

  function pickMention(person: MentionPerson) {
    if (!mention) return;
    insertMention(textareaRef.current, value, mention, person.username, setValue);
    setMention(null);
    setMentionIndex(0);
    requestAnimationFrame(() => onPicked?.());
  }

  function updateMention(node: HTMLTextAreaElement) {
    setMention(mentionAt(node.value, node.selectionStart ?? node.value.length));
    setMentionIndex(0);
  }

  function clearMention() {
    setMention(null);
  }

  /** Returns true when a mention menu key was used. */
  function mentionKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestions.length === 0) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setMentionIndex((index) => (index + 1) % suggestions.length);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setMentionIndex((index) => (index - 1 + suggestions.length) % suggestions.length);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      pickMention(suggestions[mentionIndex] ?? suggestions[0]);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setMention(null);
      return true;
    }
    return false;
  }

  return { suggestions, mentionIndex, pickMention, updateMention, clearMention, mentionKeyDown };
}
