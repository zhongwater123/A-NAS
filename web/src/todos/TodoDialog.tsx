import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import { formatYuan, parseYuan } from "../lib/money";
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
  updateTodo,
} from "./api";
import { accountName } from "./format";
import { forgetUnreadableTodos, readTodoEditList, useTodoOwners } from "./queries";
import { asDraft, type Draft, DraftOnly, sameFields, TodoConflict } from "./TodoConflict";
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
  onUnchangedConflict,
}: {
  userId: string;
  todo?: Todo;
  container: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSaved: (saved: Todo, created: boolean) => void;
  onRecovered: (existing: Todo) => void;
  onUnchangedConflict: () => void;
}) {
  const people = usePeople();
  const active = useTodoOwners(userId);
  const [draft, setDraft] = useState(() => asDraft(todo));
  const { title, category, due, ownerId, amount } = draft;
  const change = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((old) => ({ ...old, [key]: value }));
  const [editingTodo, setEditingTodo] = useState(todo);
  const [reviewed, setReviewed] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const focusTitle = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const [sameSession] = useState(watchSession);
  const sending = useRef(false);
  const reading = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // One key for every attempt to create from this dialog, so a retry adds it once.
  const key = useRef<string>(undefined);
  const unconfirmed = useRef(false);
  const [recovery, setRecovery] = useState<{ existing: Todo; editing: boolean }>();
  const needsEdit = recovery && !recovery.editing;
  const [conflict, setConflict] = useState<
    { state: "checking" | "retry" | "inaccessible" } | { state: "review"; latest: Todo }
  >();

  useLayoutEffect(() => {
    const dialog = new AbortController();
    lifetime.current = dialog;
    return () => dialog.abort();
  }, []);
  useLayoutEffect(() => {
    if (focusTitle.current) {
      focusTitle.current = false;
      titleInput.current?.focus();
    }
  }, [editingTodo]);

  const length = [...title.trim()].length;
  const cents = amount.trim() ? parseYuan(amount) : undefined;
  const amountWrong = amount.trim() !== "" && cents === undefined;
  const fields = {
    title: title.trim(),
    category,
    ...(due ? { due } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(cents === undefined ? {} : { amountCents: cents }),
  };
  const dirty = amountWrong || !sameFields(fields, editingTodo ?? recovery?.existing ?? { title: "" });
  // Only active accounts are offered; a to-do's owner whose account was
  // disabled or is gone stays chosen, under the name it had.
  const owners: Array<{ id: string; name: string; disabled?: boolean }> = active.map((owner) => ({
    id: owner.id,
    name: nameOfAccount(people, owner.id, owner.username),
  }));
  if (editingTodo?.ownerId && !owners.some((owner) => owner.id === editingTodo.ownerId))
    owners.push({ id: editingTodo.ownerId, name: accountName(people, editingTodo.ownerId, editingTodo.ownerName) });
  const ownerUnavailable = reviewed && Boolean(ownerId) && !owners.some((owner) => owner.id === ownerId);
  const draftOwner = !ownerId
    ? "全家"
    : (owners.find((owner) => owner.id === ownerId)?.name ?? accountName(people, ownerId, undefined));
  if (ownerUnavailable) owners.push({ id: ownerId, name: draftOwner, disabled: true });
  const ready = length > 0 && length <= TITLE_MAX && !amountWrong && !ownerUnavailable && (!reviewed || dirty);
  const locked = busy || Boolean(conflict);

  const sessionLost = (caught?: unknown) => {
    if (sameSession() && !(caught instanceof APIError && caught.status === 401)) return false;
    forgetUnreadableTodos(userId);
    onClose();
    return true;
  };

  const readLatest = async (base: Todo) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || reading.current || sessionLost()) return;
    reading.current = true;
    setConflict({ state: "checking" });
    try {
      const items = await readTodoEditList(userId, () => !signal.aborted && sameSession());
      if (signal.aborted || sessionLost()) return;
      const matches = items?.filter((item) => item.id === base.id);
      if (!matches || matches.length > 1) {
        setConflict({ state: "retry" });
        return;
      }
      const latest = matches[0];
      if (!latest || latest.scope !== base.scope) {
        forgetUnreadableTodos(userId, base.id);
        setConflict({ state: "inaccessible" });
      } else if (!Number.isSafeInteger(latest.version) || latest.version <= base.version) {
        setConflict({ state: "retry" });
      } else {
        setConflict({ state: "review", latest });
      }
    } catch (caught) {
      if (signal.aborted || sessionLost(caught)) return;
      if (caught instanceof APIError && (caught.status === 403 || caught.status === 404)) {
        forgetUnreadableTodos(userId);
        setConflict({ state: "inaccessible" });
      } else setConflict({ state: "retry" });
    } finally {
      reading.current = false;
    }
  };

  const save = async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || !ready || sending.current || needsEdit || conflict || sessionLost()) return;
    sending.current = true;
    setBusy(true);
    setProblem("");
    try {
      if (editingTodo) {
        const saved = await updateTodo(editingTodo.id, { ...fields, version: editingTodo.version }, signal);
        if (!signal.aborted && !sessionLost()) onSaved(saved, false);
      } else {
        key.current ??= requestKey();
        const saved = await addTodo({ requestKey: key.current, ...fields });
        if (signal.aborted || sessionLost()) return;
        if (unconfirmed.current && !sameFields(saved, fields)) {
          // Another member may have edited the item even if this draft
          // never changed. Show the current row before offering an edit.
          setRecovery({ existing: saved, editing: false });
          onRecovered(saved);
          setProblem("待办已存在，但未能确认这次填写的内容已保存。");
          return;
        }
        onSaved(saved, true);
      }
    } catch (caught) {
      if (signal.aborted || sessionLost(caught)) return;
      if (editingTodo && caught instanceof APIError) {
        if (caught.status === 409 && caught.code === "changed") {
          if (dirty) void readLatest(editingTodo);
          else onUnchangedConflict();
          return;
        }
        if (caught.status === 404 || (caught.status === 403 && caught.code === "forbidden")) {
          forgetUnreadableTodos(userId, editingTodo.id);
          setConflict({ state: "inaccessible" });
          return;
        }
      }
      if (!editingTodo && caught instanceof APIError && (caught.status === 0 || caught.status >= 500)) {
        // The server may have saved it and not got to say so.
        unconfirmed.current = true;
      }
      setProblem(errorText(caught, "todos"));
    } finally {
      sending.current = false;
      if (!signal.aborted) setBusy(false);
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
          {!needsEdit && conflict?.state !== "inaccessible" && (
            <button type="submit" form="td-dialog-form" className={styles.tdPrimary} disabled={!ready || locked}>
              {busy ? "正在保存…" : "保存"}
            </button>
          )}
        </>
      }
    >
      {conflict?.state === "inaccessible" && editingTodo ? (
        <DraftOnly base={editingTodo} draft={draft} owner={draftOwner} />
      ) : (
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
            <input
              ref={titleInput}
              value={title}
              onChange={(event) => change("title", event.target.value)}
              disabled={locked}
            />
          </Field>
          <div className={styles.tdFormRow}>
            <Field label="类别">
              <select
                value={category}
                onChange={(event) => change("category", event.target.value as TodoCategory)}
                disabled={locked}
              >
                {CATEGORIES.map((value) => (
                  <option key={value} value={value}>
                    {CATEGORY_LABEL[value]}（{CATEGORY_ACTION[value]}）
                  </option>
                ))}
              </select>
            </Field>
            <Field label="截止日">
              <input
                type="date"
                value={due}
                onChange={(event) => change("due", event.target.value)}
                disabled={locked}
              />
            </Field>
          </div>
          <div className={styles.tdFormRow}>
            <Field label="谁的" hint={ownerUnavailable ? "暂时不能选择这个账号，请重新选择。" : undefined}>
              <select value={ownerId} onChange={(event) => change("ownerId", event.target.value)} disabled={locked}>
                <option value="">全家</option>
                {owners.map((owner) => (
                  <option key={owner.id} value={owner.id} disabled={owner.disabled}>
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
                onChange={(event) => change("amount", event.target.value)}
                disabled={locked}
              />
            </Field>
          </div>
          {problem && (
            <p className={styles.tdProblem} role="alert">
              {problem}
            </p>
          )}
          {recovery && !conflict && !reviewed && (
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
                    setEditingTodo(recovery.existing);
                    titleInput.current?.focus();
                  }}
                >
                  编辑已存在待办
                </button>
              )}
            </div>
          )}
          {conflict?.state === "checking" && <p role="status">正在读取最新版，草稿还在…</p>}
          {conflict?.state === "retry" && editingTodo && (
            <div className={styles.tdConflict}>
              <p className={styles.tdProblem} role="alert">
                暂未读到更新的版本。你填写的内容仍在，不能保存。
              </p>
              <button type="button" className={styles.tdSecondary} onClick={() => void readLatest(editingTodo)}>
                重新读取待办
              </button>
            </div>
          )}
          {conflict?.state === "review" && editingTodo && (
            <TodoConflict
              base={editingTodo}
              draft={draft}
              latest={conflict.latest}
              people={people}
              draftOwner={draftOwner}
              onApply={(next) => {
                if (sessionLost()) return;
                focusTitle.current = true;
                setEditingTodo(conflict.latest);
                setDraft(next);
                setConflict(undefined);
                setRecovery(undefined);
                setReviewed(true);
              }}
            />
          )}
          {reviewed && !conflict && !problem && (
            <p className={styles.tdFieldHint} role="status">
              {dirty ? "已按最新版整理草稿，还没有保存。" : "已采用最新版，没有其他更改。"}
            </p>
          )}
        </form>
      )}
    </Modal>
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
