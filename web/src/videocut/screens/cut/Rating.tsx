// 赞 and 踩 of one reply (M8-7), under it, left aligned. 赞 lights and is
// kept at once; again takes it back. 踩 lights and opens, under the reply,
// 哪里不对: five reasons, 说说你想要的 and 提交 / 取消. 提交 keeps the 踩 with
// them, folds it, and says 已记录，谢谢 in a toast; the 踩 stays lit. 取消
// folds it, and neither lights (prototype 676–679; where the prototype has
// it, it is followed, 用户 12-04): a 赞 given before is taken back. 踩 again takes it
// back. The sample's replies are rated too; the inspector is read only while
// the film exports. Not A-NAS's feedback.
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { useId, useState } from "react";

import type { AssistantRating } from "../../api/client";
import { useCut } from "../../app/cutStore";
import { useAssistant } from "../../app/features";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./cut.module.css";

const { chat } = messages;

type Reason = NonNullable<AssistantRating["reasons"]>[number];
const REASONS = Object.keys(chat.reasons) as Reason[];
// WANTED_MAX is the contract's longest 说说你想要的.
const WANTED_MAX = 200;

export function Rating({ workId, messageId, rating }: { workId: string; messageId: string; rating?: "up" | "down" }) {
  const { rate } = useAssistant(workId);
  const toast = useToast();
  const exporting = useCut((state) => state.mode === "exporting");
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [reasons, setReasons] = useState<Reason[]>([]);
  const [wanted, setWanted] = useState("");
  const id = useId();

  const send = async (to: AssistantRating) => {
    setSending(true);
    try {
      return await rate(messageId, to);
    } finally {
      setSending(false);
    }
  };
  // 取消: folded, and neither lights; a 赞 kept before is taken back.
  const cancel = () => {
    setOpen(false);
    if (rating === "up") void send({ rating: "none" });
  };
  const up = () => {
    if (open) {
      setOpen(false);
      if (rating !== "up") void send({ rating: "up" });
      return;
    }
    void send({ rating: rating === "up" ? "none" : "up" });
  };
  const down = () => {
    if (open) return cancel();
    if (rating === "down") return void send({ rating: "none" });
    setReasons([]);
    setWanted("");
    setOpen(true);
  };
  const submit = async () => {
    const text = wanted.trim();
    const taken = await send({ rating: "down", reasons, ...(text ? { text } : {}) });
    if (!taken) return;
    setOpen(false);
    toast(chat.recorded);
  };

  const off = sending || exporting;
  return (
    <div className={styles.rating}>
      <div className={styles.thumbs}>
        <button
          type="button"
          className={styles.thumb}
          title={chat.up}
          aria-label={chat.up}
          aria-pressed={rating === "up" && !open}
          disabled={off}
          onClick={up}
        >
          <ThumbsUp size={16} />
        </button>
        <button
          type="button"
          className={styles.thumb}
          title={chat.down}
          aria-label={chat.down}
          aria-pressed={rating === "down" || open}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          disabled={off}
          onClick={down}
        >
          <ThumbsDown size={16} />
        </button>
      </div>
      {open && (
        <fieldset id={id} className={styles.whatsWrong} disabled={off}>
          <legend>{chat.whatsWrong}</legend>
          {REASONS.map((reason) => (
            <label key={reason} className={styles.reason}>
              <input
                type="checkbox"
                checked={reasons.includes(reason)}
                onChange={(event) =>
                  setReasons((now) => (event.target.checked ? [...now, reason] : now.filter((r) => r !== reason)))
                }
              />
              {chat.reasons[reason]}
            </label>
          ))}
          <textarea
            aria-label={chat.wanted}
            placeholder={chat.wanted}
            maxLength={WANTED_MAX}
            value={wanted}
            onChange={(event) => setWanted(event.target.value)}
          />
          <div className={styles.layerActions}>
            <button type="button" className={styles.layerButton} onClick={cancel}>
              {messages.cancel}
            </button>
            <button type="button" className={`${styles.layerButton} ${styles.primary}`} onClick={() => void submit()}>
              {chat.submit}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  );
}
