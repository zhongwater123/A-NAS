import s from "./VenusMark.module.css";

export function VenusStar() {
  return (
    <svg width="20" height="20" viewBox="0 0 60 60" aria-hidden="true">
      <path fill="currentColor" d="M30 0Q34 26 60 30 34 34 30 60 26 34 0 30 26 26 30 0" />
    </svg>
  );
}

export function VenusMark() {
  return (
    <span className={s.mark}>
      Venus
      <VenusStar />
    </span>
  );
}
