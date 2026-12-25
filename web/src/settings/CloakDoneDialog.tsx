import { CircleCheck } from "lucide-react";
import { type FormEvent, useState } from "react";

import { errorText } from "../api/errorMessages";
import { type CloakDoneWhat, markDone } from "../cloak/api";
import { Banner, Field, IconTile, Modal, Segmented } from "./parts";
import styles from "./settings.module.css";

// DoneTarget is one broker of one profile, and what the member can say they did about it.
export interface DoneTarget {
  profile: string;
  broker: string;
  brokerName: string;
  choices: CloakDoneWhat[];
}

const whatWords: Record<CloakDoneWhat, string> = {
  clicked_link: "点过确认链接",
  submitted_form: "在它的网页提交了",
  sent_info: "补过材料了",
  not_doing: "不打算办了",
};

// DoneDialog records what the member did themselves about a broker: the cloak cannot click
// a link, fill in a form or send papers for them. It is their own word, so no card follows.
export function DoneDialog({
  target,
  onClose,
  onDone,
}: {
  target: DoneTarget;
  onClose: () => void;
  onDone: (label: string) => void;
}) {
  const [what, setWhat] = useState<CloakDoneWhat>(target.choices[0]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const done = await markDone(target.profile, { broker: target.broker, what, note: note.trim() });
      onDone(done.label);
    } catch (caught) {
      setError(errorText(caught, "cloak"));
      setBusy(false);
    }
  };
  const title = `${target.brokerName}：我办完了`;
  return (
    <Modal
      title={title}
      description="斗篷不替你点链接、填表或补材料。你自己办了什么，在这里记一笔，账本里会留下这一条。"
      icon={<IconTile tone="accent" icon={CircleCheck} size="lg" />}
      busy={busy}
      onClose={onClose}
    >
      {/* Only the member says what they did: VNAS neither reads this nor presses it. */}
      <form
        className={styles.setDialogForm}
        aria-label={title}
        data-vnas-private="隐形斗篷的办理记录"
        onSubmit={submit}
      >
        {target.choices.length > 1 && (
          <Field label="办了什么" group>
            <Segmented
              label="办了什么"
              value={what}
              choices={target.choices.map((value) => ({ value, label: whatWords[value] }))}
              onChange={setWhat}
            />
          </Field>
        )}
        <Field
          label={what === "not_doing" ? "为什么不办" : "说明（可不填）"}
          hint={what === "not_doing" ? "写一句，以后翻账本看得懂" : "比如表单给的回执号"}
        >
          <textarea
            className={styles.setInput}
            data-picture-blank=""
            rows={2}
            maxLength={500}
            required={what === "not_doing"}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
        {error && <Banner tone="error">{error}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} primary`} disabled={busy}>
            {busy ? "正在记…" : "记下来"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// doneChoices says what the member can record about a case, by what it waits for; none when
// it waits for nobody.
export function doneChoices(outcome?: string): CloakDoneWhat[] {
  switch (outcome) {
    case "verify_link":
      return ["clicked_link", "not_doing"];
    case "needs_info":
      return ["sent_info", "not_doing"];
    case "rejected":
    case "bounced":
      return ["not_doing"];
    default:
      return [];
  }
}
