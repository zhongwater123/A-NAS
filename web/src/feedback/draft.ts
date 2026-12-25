import { useEffect, useRef, useState } from "react";

// An image picked, pasted, dropped or captured but not yet sent; url is an
// object URL for its preview.
export interface AddedImage {
  key: string;
  blob: Blob;
  url: string;
  label: string;
}
export interface Draft {
  text: string;
  added: AddedImage[];
}
export const emptyDraft: Draft = { text: "", added: [] };

// releaseDraft frees the previews of a draft that is sent or thrown away.
export function releaseDraft(draft: Draft) {
  for (const image of draft.added) URL.revokeObjectURL(image.url);
}

// The channel owns the composer's draft even while its panel code is loading.
// Each edit creates a snapshot. A request may finish after a newer edit.
export function useFeedbackDraft() {
  const [draft, setDraft] = useState(emptyDraft);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const current = useRef(draft);
  const lastPrefill = useRef("");

  useEffect(() => () => releaseDraft(current.current), []);

  function change(next: Draft) {
    current.current = next;
    setDraft(next);
    setError("");
  }

  function prefill(text: string) {
    const previous = current.current;
    if (previous.text.trim() && previous.text !== lastPrefill.current) return;
    lastPrefill.current = text;
    change({ ...previous, text });
  }

  function sent(submitted: Draft) {
    if (current.current !== submitted) return;
    releaseDraft(submitted);
    lastPrefill.current = "";
    change(emptyDraft);
  }

  return { draft, change, prefill, sent, error, setError, sending, setSending };
}
