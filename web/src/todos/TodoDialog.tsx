import { type ReactNode, type RefObject, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import { formatYuan, parseYuan, yuanText } from "../lib/money";
import { nameOfAccount, usePeople } from "../people/people";
import { Modal, ModalClose } from "../ui/modal";
import {
  addTodo,
  CATEGORIES,
  CATEGORY_ACTION,
  CATEGORY_LABEL,
  requestKey,
  TITLE_MAX,
  type Todo,
  type TodoCategory,
  type TodoFields,
  updateTodo,
} from "./api";
import { accountName } from "./format";
import { useTodoOwners } from "./queries";
import styles from "./todos.module.css";

// TodoDialog adds a to-do, or edits one from the version it was read at.
// Only what it is about is required; a to-do added by hand is the whole
// family's. The rules for each field are in docs/specs/family-todos.md.
export function TodoDialog({
  userId,
  todo,
  container,
  onClose,
  onSaved,
  onRecovered,
  onChanged,
}: {
  userId: string;
  todo?: Todo;
  container: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSaved: (saved: Todo, created: boolean) => void;
  onRecovered: (existing: Todo) => void;
  // Someone else saved the to-do since it was read.
  onChanged: () => void;
}) {
  const people = usePeople();
  const active = useTodoOwners(userId);
  const [title, setTitle] = useState(todo?.title ?? "");
  const titleInput = useRef<HTMLInputElement>(null);
  const [category, setCategory] = useState<TodoCategory>(todo?.category ?? "other");
  const [due, setDue] = useState(todo?.due ?? "");
  const [ownerId, setOwnerId] = useState(todo?.ownerId ?? "");
  const [amount, setAmount] = useState(todo?.amountCents === undefined ? "" : yuanText(todo.amountCents));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // One key for every attempt from this dialog, so a retry adds it once.
  const key = useRef<string>(undefined);
  const unconfirmed = useRef(false);
  const [recovery, setRecovery] = useState<{ existing: Todo; editing: boolean }>();
  const needsEdit = recovery && !recovery.editing;
  const editingTodo = todo ?? (recovery?.editing ? recovery.existing : undefined);

  const length = [...title.trim()].length;
  const cents = amount.trim() ? parseYuan(amount) : undefined;
  const amountWrong = amount.trim() !== "" && cents === undefined;
  const ready = length > 0 && length <= TITLE_MAX && !amountWrong;
  const fields = {
    title: title.trim(),
    category,
    ...(due ? { due } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(cents === undefined ? {} : { amountCents: cents }),
  };
  const dirty = amountWrong || !sameFields(fields, todo ?? recovery?.existing ?? { title: "" });
  // Only active accounts are offered; a to-do's owner whose account was
  // disabled or is gone stays chosen, under the name it had.
  const owners = active.map((owner) => ({ id: owner.id, name: nameOfAccount(people, owner.id, owner.username) }));
  if (editingTodo?.ownerId && !owners.some((owner) => owner.id === editingTodo.ownerId))
    owners.push({ id: editingTodo.ownerId, name: accountName(people, editingTodo.ownerId, editingTodo.ownerName) });

  const save = async () => {
    if (!ready || busy || needsEdit) return;
    setBusy(true);
    setProblem("");
    try {
      if (editingTodo) onSaved(await updateTodo(editingTodo.id, { ...fields, version: editingTodo.version }), false);
      else {
        key.current ??= requestKey();
        const saved = await addTodo({ requestKey: key.current, ...fields });
        if (unconfirmed.current && !sameFields(saved, fields)) {
          // Another member may have edited the item even if this draft
          // never changed. Show the current row before offering an edit.
          setRecovery({ existing: saved, editing: false });
          onRecovered(saved);
          setProblem("待办已存在，但未能确认这次填写的内容已保存。");
          setBusy(false);
          return;
        }
        onSaved(saved, true);
      }
    } catch (caught) {
      setBusy(false);
      if (editingTodo && caught instanceof APIError && caught.code === "changed") onChanged();
      else {
        if (!editingTodo && caught instanceof APIError && (caught.status === 0 || caught.status >= 500)) {
          // The server may have saved it and not got to say so: the connection
          // broke, or the web entry answered 502 as the service restarted.
          unconfirmed.current = true;
        }
        setProblem(errorText(caught, "todos"));
      }
    }
  };

  return (
    <Modal
      title={editingTodo ? "编辑待办" : "新建待办"}
      container={container}
      busy={busy}
      dirty={dirty}
      onClose={onClose}
      footer={
        <>
          <span className={styles.tdGrow} />
          <ModalClose className={styles.tdSecondary} disabled={busy}>
            取消
          </ModalClose>
          {!needsEdit && (
            <button type="submit" form="td-dialog-form" className={styles.tdPrimary} disabled={!ready || busy}>
              {busy ? "正在保存…" : "保存"}
            </button>
          )}
        </>
      }
    >
      <form
        id="td-dialog-form"
        className={styles.tdForm}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field
          label="什么事"
          hint={
            <span className={length > TITLE_MAX ? styles.urgent : ""}>
              {length}/{TITLE_MAX} 个字
            </span>
          }
        >
          <input ref={titleInput} value={title} onChange={(event) => setTitle(event.target.value)} disabled={busy} />
        </Field>
        <div className={styles.tdFormRow}>
          <Field label="类别">
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value as TodoCategory)}
              disabled={busy}
            >
              {CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {CATEGORY_LABEL[value]}（{CATEGORY_ACTION[value]}）
                </option>
              ))}
            </select>
          </Field>
          <Field label="截止日">
            <input type="date" value={due} onChange={(event) => setDue(event.target.value)} disabled={busy} />
          </Field>
        </div>
        <div className={styles.tdFormRow}>
          <Field label="谁的">
            <select value={ownerId} onChange={(event) => setOwnerId(event.target.value)} disabled={busy}>
              <option value="">全家</option>
              {owners.map((owner) => (
                <option key={owner.id} value={owner.id}>
                  {owner.name}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="金额（元）"
            hint={amountWrong ? <span className={styles.urgent}>请填写数字，最多两位小数</span> : undefined}
          >
            <input
              value={amount}
              inputMode="decimal"
              onChange={(event) => setAmount(event.target.value)}
              disabled={busy}
            />
          </Field>
        </div>
        {problem && (
          <p className={styles.tdProblem} role="alert">
            {problem}
          </p>
        )}
        {recovery && (
          <div>
            <p className={styles.tdFieldHint}>
              重试时查到的内容：
              {[
                recovery.existing.title,
                CATEGORY_LABEL[recovery.existing.category],
                recovery.existing.due ?? "不限日期",
                recovery.existing.ownerId
                  ? accountName(people, recovery.existing.ownerId, recovery.existing.ownerName)
                  : "全家",
                recovery.existing.amountCents === undefined ? "未填金额" : formatYuan(recovery.existing.amountCents),
              ].join(" · ")}
            </p>
            {needsEdit && (
              <button
                type="button"
                className={styles.tdPrimary}
                onClick={() => {
                  setProblem("");
                  setRecovery({ ...recovery, editing: true });
                  titleInput.current?.focus();
                }}
              >
                编辑已存在待办
              </button>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}

// Compare just the submitted fields, with omitted optional values treated
// the same as the server's defaults. Zero is a supplied amount.
function sameFields(a: TodoFields, b: TodoFields): boolean {
  return (
    a.title === b.title &&
    (a.category ?? "other") === (b.category ?? "other") &&
    (a.due ?? "") === (b.due ?? "") &&
    (a.ownerId ?? "") === (b.ownerId ?? "") &&
    a.amountCents === b.amountCents
  );
}

// Field lays out a labelled form control, with its hint under it, outside
// the label so the control's name stays the label's.
function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.tdField}>
      <label>
        <span>{label}</span>
        {children}
      </label>
      {hint && <span className={styles.tdFieldHint}>{hint}</span>}
    </div>
  );
}
