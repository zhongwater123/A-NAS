import { ArrowLeft, Check } from "lucide-react";
import type { ReactNode } from "react";

import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { VenusMark } from "../../ui/VenusMark";
import s from "./refine.module.css";

export function StudioHeader({
  stage,
  back,
  name,
  children,
  disabled,
}: {
  stage?: 2 | 3;
  disabled?: boolean;
  back: () => void;
  name?: string;
  children?: ReactNode;
}) {
  return (
    <header className={s.header}>
      <div className={s.brand}>
        <button type="button" aria-label={m.back} disabled={disabled} onClick={back}>
          <ArrowLeft size={18} />
          <VenusMark />
        </button>
        {name && (
          <span className={s.project} title={name}>
            {name}
          </span>
        )}
      </div>
      {stage && (
        <ol className={s.steps}>
          {[t.firstStage, t.making, t.title].map((label, i) => (
            <li key={label} aria-current={i + 1 === stage ? "step" : undefined} data-past={i + 1 < stage}>
              <span aria-hidden="true">{i + 1 < stage ? <Check size={12} /> : i + 1}</span>
              {label}
            </li>
          ))}
        </ol>
      )}
      <div className={s.tools}>{children}</div>
    </header>
  );
}
