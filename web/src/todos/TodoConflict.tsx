import { useId, useState } from "react";

import { formatYuan, parseYuan, yuanText } from "../lib/money";
import type { People } from "../people/people";
import { CATEGORY_LABEL, type Todo, type TodoCategory, type TodoFields } from "./api";
import { accountName } from "./format";
import styles from "./todos.module.css";

export interface Draft {
  title: string;
  category: TodoCategory;
  due: string;
  ownerId: string;
  amount: string;
}

export function asDraft(todo?: Todo): Draft {
  return {
    title: todo?.title ?? "",
    category: todo?.category ?? "other",
    due: todo?.due ?? "",
    ownerId: todo?.ownerId ?? "",
    amount: todo?.amountCents === undefined ? "" : yuanText(todo.amountCents),
  };
}

const labels = {
  title: "什么事",
  category: "类别",
  due: "截止日",
  ownerId: "谁的",
  amount: "金额（元）",
} satisfies Record<keyof Draft, string>;

type DraftField = keyof Draft;
const fields = Object.keys(labels) as DraftField[];

function value(draft: Draft, field: DraftField): string | number {
  if (field === "title") return draft.title.trim();
  if (field === "amount") return parseYuan(draft.amount) ?? draft.amount.trim();
  return draft[field];
}

function changed(before: Draft, draft: Draft): DraftField[] {
  return fields.filter((field) => value(before, field) !== value(draft, field));
}

function display(draft: Draft, field: DraftField, owner: string) {
  if (field === "category") return CATEGORY_LABEL[draft.category];
  if (field === "due") return draft.due || "不限日期";
  if (field === "ownerId") return owner;
  if (field !== "amount") return draft[field];
  const cents = parseYuan(draft.amount);
  return cents === undefined ? draft.amount.trim() || "未填金额" : formatYuan(cents);
}

// summary is what a to-do holds, in one line.
export const summary = (todo: Todo, owner: string) =>
  fields.map((field) => display(asDraft(todo), field, owner)).join(" · ");

function Definitions({ draft, keys, owner }: { draft: Draft; keys: DraftField[]; owner: string }) {
  return (
    <dl className={styles.tdDifferences}>
      {keys.map((field) => (
        <div key={field}>
          <dt>{labels[field]}</dt>
          <dd>{display(draft, field, owner)}</dd>
        </div>
      ))}
    </dl>
  );
}

// Only the values the member entered are shown once access to the row is
// lost. The original form and any latest server values are no longer shown.
export function DraftOnly({ base, draft, owner }: { base: Todo; draft: Draft; owner: string }) {
  const own = changed(asDraft(base), draft);
  return (
    <div className={styles.tdConflict}>
      <p className={styles.tdProblem} role="alert">
        暂时无法再读取这条待办，不能保存。
      </p>
      {own.length > 0 && (
        <>
          <strong>你填写的内容</strong>
          <Definitions draft={draft} keys={own} owner={owner} />
        </>
      )}
    </div>
  );
}

export function TodoConflict({
  base,
  draft,
  latest,
  people,
  draftOwner,
  onApply,
}: {
  base: Todo;
  draft: Draft;
  latest: Todo;
  people: People;
  draftOwner: string;
  onApply: (next: Draft) => void;
}) {
  const group = useId();
  const [choices, setChoices] = useState<Partial<Record<DraftField, "mine" | "latest">>>({});
  const newest = asDraft(latest);
  const before = asDraft(base);
  const own = changed(before, draft);
  const both = own.filter(
    (field) => value(before, field) !== value(newest, field) && value(draft, field) !== value(newest, field),
  );
  const latestOwner = latest.ownerId ? accountName(people, latest.ownerId, latest.ownerName) : "全家";
  const decided = both.every((field) => choices[field]);
  const apply = () => {
    if (!decided) return;
    let next = newest;
    for (const field of own) {
      if (!both.includes(field) || choices[field] === "mine") next = { ...next, [field]: draft[field] };
    }
    onApply(next);
  };
  return (
    <div className={styles.tdConflict}>
      <p className={styles.tdProblem} role="status">
        别人刚改过这件事，你填写的内容还没保存。
      </p>
      <section aria-label="最新版待办">
        <strong>
          最新版 · {latest.status === "done" ? "已处理" : latest.status === "ignored" ? "已忽略" : "待处理"}
        </strong>
        <Definitions draft={newest} keys={fields} owner={latestOwner} />
      </section>
      {both.length > 0 && <p>这些栏两边都改过，请选择保留哪一版。</p>}
      {both.map((field) => (
        <fieldset key={field} className={styles.tdConflictChoice}>
          <legend>{labels[field]}</legend>
          {(["mine", "latest"] as const).map((choice) => (
            <label key={choice}>
              <input
                type="radio"
                name={`${group}-${field}`}
                checked={choices[field] === choice}
                onChange={() => setChoices((current) => ({ ...current, [field]: choice }))}
              />
              {choice === "mine"
                ? `保留我的：${display(draft, field, draftOwner)}`
                : `使用最新版：${display(newest, field, latestOwner)}`}
            </label>
          ))}
        </fieldset>
      ))}
      <p className={styles.tdFieldHint}>没改的栏沿用最新版。应用选择只更新草稿，不会保存。</p>
      <button type="button" className={styles.tdSecondary} onClick={apply} disabled={!decided}>
        应用选择并继续编辑
      </button>
    </div>
  );
}

// Compare just the submitted fields, with omitted optionals treated like
// the server's defaults. Zero is supplied; formatting alone is not an edit.
export function sameFields(a: TodoFields, b: TodoFields): boolean {
  return (
    a.title === b.title &&
    (a.category ?? "other") === (b.category ?? "other") &&
    (a.due ?? "") === (b.due ?? "") &&
    (a.ownerId ?? "") === (b.ownerId ?? "") &&
    a.amountCents === b.amountCents
  );
}
