import { useLayoutEffect, useRef, type RefObject } from "react";

export interface ComposerSelection {
  text: string;
  start: number;
  end: number;
}

/** Keep the range local to the mounted editor. Android may collapse it when the keyboard hides. */
export function useComposerSelection(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  scope: string | number,
) {
  const selection = useRef<ComposerSelection | null>(null);

  useLayoutEffect(() => {
    selection.current = null;
    const node = input.current;
    if (node) node.setSelectionRange(node.value.length, node.value.length);
  }, [input, scope]);

  useLayoutEffect(() => {
    const saved = selection.current;
    if (!saved || saved.text !== text) {
      selection.current = null;
      return;
    }
    // Update the native caret only after React commits the controlled value.
    // Focusing here would replace the emoji drawer with the keyboard.
    input.current?.setSelectionRange(saved.start, saved.end);
  }, [input, text]);

  const read = (): ComposerSelection => {
    const node = input.current;
    return node?.value === text
      ? { text, start: node.selectionStart, end: node.selectionEnd }
      : { text, start: text.length, end: text.length };
  };

  const insert = (token: string, range = selection.current ?? read()) => {
    const { start, end } = range.text === text ? range : read();
    const next = text.slice(0, start) + token + text.slice(end);
    const caret = start + token.length;
    selection.current = { text: next, start: caret, end: caret };
    if (next === text) input.current?.setSelectionRange(caret, caret);
    return next;
  };

  return {
    read, insert,
    remember: () => { selection.current = read(); },
    reset: () => { selection.current = null; },
  };
}
