// composing is true for a key press that belongs to the input method: one made
// while pinyin candidates are open, and the Enter that confirms one, which
// Safari sends after the composition has ended, with keyCode 229. Such a key
// picks text; it must not submit, move focus or close anything. React callers
// pass event.nativeEvent, since React's own event has no isComposing.
export function composing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
