// Dialogs and toasts that windows open inside themselves: a confirmation, a
// name to enter, a result with an undo. They follow the window's palette
// through the --ph-* variables its root sets.
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import feedbackStyles from "./feedback.module.css";
import { useReturnFocus } from "./useReturnFocus";
import { toastPlaceInView } from "./useWindowShown";

type DialogRequest =
  | {
      kind: "prompt";
      title: string;
      label: string;
      value: string;
      confirm: string;
      maxLength: number;
      selection?: [number, number];
      resolve: (value?: string) => void;
    }
  | {
      kind: "confirm";
      title: string;
      message: ReactNode;
      confirm: string;
      danger: boolean;
      resolve: (ok: boolean) => void;
    };

// useDialogs replaces window.prompt and window.confirm with dialogs inside
// the photos window; each call resolves when the dialog closes. A prompt
// selects its whole value for typing over, or the selection it is given: a
// file's name without its extension, as 文件管理 does.
export function useDialogs() {
  const [request, setRequest] = useState<DialogRequest>();
  const prompt = useCallback(
    (options: {
      title: string;
      label: string;
      value?: string;
      confirm?: string;
      maxLength?: number;
      selection?: [number, number];
    }) =>
      new Promise<string | undefined>((resolve) =>
        setRequest({ kind: "prompt", value: "", confirm: "确定", maxLength: 100, ...options, resolve }),
      ),
    [],
  );
  const confirm = useCallback(
    (options: { title: string; message: ReactNode; confirm: string; danger?: boolean }) =>
      new Promise<boolean>((resolve) => setRequest({ kind: "confirm", danger: false, ...options, resolve })),
    [],
  );
  const close = (value?: string | boolean) => {
    if (!request) return;
    setRequest(undefined);
    if (request.kind === "prompt") request.resolve(typeof value === "string" ? value : undefined);
    else request.resolve(value === true);
  };
  const dialog = request ? <Dialog request={request} onClose={close} /> : null;
  return { prompt, confirm, dialog, open: Boolean(request) };
}

function Dialog({ request, onClose }: { request: DialogRequest; onClose: (value?: string | boolean) => void }) {
  const [value, setValue] = useState(request.kind === "prompt" ? request.value : "");
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const selection = request.kind === "prompt" ? request.selection : undefined;
    if (input.current) {
      input.current.focus();
      if (selection) input.current.setSelectionRange(...selection);
      else input.current.select();
    } else button.current?.focus();
  }, [request]);
  // Once the dialog is gone; without it the window's keys have no target.
  const returnFocus = useEffectEvent(useReturnFocus());
  useEffect(() => () => returnFocus(), []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (request.kind === "prompt") {
      const trimmed = value.trim();
      if (trimmed) onClose(trimmed);
    } else onClose(true);
  };
  return (
    <div
      className={feedbackStyles.phDialogBackdrop}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        className={feedbackStyles.phDialog}
        role="dialog"
        aria-modal="true"
        aria-label={request.title}
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <h3>{request.title}</h3>
        {request.kind === "prompt" ? (
          <label>
            <span>{request.label}</span>
            <input
              ref={input}
              className={feedbackStyles.phDialogField}
              value={value}
              maxLength={request.maxLength}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
        ) : (
          <div className={feedbackStyles.phDialogMessage}>{request.message}</div>
        )}
        <div className={feedbackStyles.phDialogActions}>
          <button type="button" onClick={() => onClose()}>
            取消
          </button>
          <button
            ref={button}
            type="submit"
            className={request.kind === "confirm" && request.danger ? feedbackStyles.danger : "primary"}
            disabled={request.kind === "prompt" && !value.trim()}
          >
            {request.confirm}
          </button>
        </div>
      </form>
    </div>
  );
}

// details unfold under the text, behind a button named detailsLabel ("原因"
// unless given). Once unfolded, the toast stays until it is closed.
export interface Toast {
  text: string;
  tone?: "done" | "error";
  action?: { label: string; run: () => void };
  details?: string[];
  detailsLabel?: string;
}

// useToasts shows short outcomes at the bottom of the window; an action such
// as undo stays a little longer. inView says whether one shown now can be
// seen, for an outcome the desktop tells of otherwise.
export function useToasts() {
  // Whether a toast's details are unfolded is kept with it: a window may show
  // its toasts somewhere else meanwhile, as 相册 does over an open photo.
  const [toasts, setToasts] = useState<Array<Toast & { id: number; expanded?: boolean }>>([]);
  const next = useRef(0);
  const stack = useRef<HTMLDivElement>(null);
  const inView = useCallback(() => stack.current !== null && toastPlaceInView(stack.current), []);
  // Pending dismissals, by toast, end with the window that showed them.
  const timers = useRef(new Map<number, number>());
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) window.clearTimeout(timer);
    },
    [],
  );
  // held are the toasts whose reasons the member opened: neither their time
  // nor newer toasts take them away, only closing them.
  const held = useRef(new Set<number>());
  const dismiss = useCallback((id: number) => {
    held.current.delete(id);
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);
  const fold = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    held.current.add(id);
    setToasts((current) => current.map((item) => (item.id === id ? { ...item, expanded: !item.expanded } : item)));
  }, []);
  const toast = useCallback(
    (value: Toast) => {
      const id = ++next.current;
      // Three at most: a new toast takes the place of the oldest ones not
      // held. Held ones stay, even when that makes more than three.
      setToasts((current) => {
        let over = current.length + 1 - 3;
        const kept = current.filter((item) => {
          if (over <= 0 || held.current.has(item.id)) return true;
          over -= 1;
          return false;
        });
        return [...kept, { ...value, id }];
      });
      const timer = window.setTimeout(
        () => {
          timers.current.delete(id);
          dismiss(id);
        },
        value.action || value.details?.length || value.tone === "error" ? 9000 : 4500,
      );
      timers.current.set(id, timer);
    },
    [dismiss],
  );
  const element = (
    <div ref={stack} className={feedbackStyles.phToasts} role="status" aria-live="polite">
      {toasts.map((item) => (
        <ToastView
          key={item.id}
          toast={item}
          expanded={Boolean(item.expanded)}
          onFold={() => fold(item.id)}
          onClose={() => dismiss(item.id)}
        />
      ))}
    </div>
  );
  return { toast, element, inView };
}

function ToastView({
  toast,
  expanded,
  onFold,
  onClose,
}: {
  toast: Toast;
  expanded: boolean;
  onFold: () => void;
  onClose: () => void;
}) {
  return (
    <div className={`${feedbackStyles.phToast} ${feedbackStyles[toast.tone ?? ""] ?? ""}`}>
      {toast.tone === "error" ? <CircleAlert /> : <CircleCheck />}
      <span>{toast.text}</span>
      {toast.details?.length ? (
        <button type="button" aria-expanded={expanded} onClick={onFold}>
          {expanded ? "收起" : (toast.detailsLabel ?? "原因")}
        </button>
      ) : null}
      {toast.action && (
        <button
          type="button"
          className={feedbackStyles.phToastAction}
          onClick={() => {
            toast.action?.run();
            onClose();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button type="button" className={feedbackStyles.phToastClose} aria-label="关闭提示" onClick={onClose}>
        <X />
      </button>
      {expanded && (
        <ul>
          {toast.details?.map((detail, index) => (
            <li key={index}>{detail}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
