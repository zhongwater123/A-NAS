import { CircleAlert, CloudOff, Maximize2, Minimize2, Minus, PanelLeftClose, X } from "lucide-react";
import { ErrorInfo, ReactNode, PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from "react";
import { ErrorBoundary, type FallbackProps } from "react-error-boundary";

import { CodeMissing } from "../ui/lazyCode";
import { phoneLayout } from "../ui/usePhoneLayout";
import { apps } from "./apps";
import styles from "./desktop.module.css";
import { WindowActiveContext } from "./windowActivation";
import { useFullscreen, WindowFullscreenContext } from "./windowFullscreen";
import { releaseSnapshotReveal, WINDOW_ID } from "./windowSnapshot";
import { MAXIMIZED_INSET, MIN_WINDOW, WindowAction, WindowModel } from "./windows";

export function AppWindow({
  model,
  dispatch,
  active = true,
  children,
}: {
  model: WindowModel;
  dispatch: (action: WindowAction) => void;
  active?: boolean;
  children: ReactNode;
}) {
  // While the pointer moves, the window keeps its place and size here and
  // tells the desktop once released, so the desktop and the other windows do
  // not re-render on every move. The pressed title bar or handle captures the
  // pointer: its moves arrive wherever the pointer goes, a press the browser
  // cancels puts the window back, and the listeners go with the element.
  const [moving, setMoving] = useState<{ x: number; y: number }>();
  const [sizing, setSizing] = useState<{ width: number; height: number }>();
  const retireGesture = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => retireGesture.current?.(), [model.id, model.minimized, model.maximized]);
  const frame = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // End any offscreen capture reveal before a restored window can paint.
  useLayoutEffect(() => {
    const element = frame.current;
    if (model.minimized && element) return () => releaseSnapshotReveal(element);
  }, [model.id, model.minimized]);
  const fullscreen = useFullscreen(content);
  const follow = <Value,>(
    press: ReactPointerEvent<HTMLElement>,
    update: (moveEvent: PointerEvent) => Value,
    show: (value?: Value) => void,
    done: (value: Value) => void,
  ) => {
    const target = press.currentTarget;
    const pointerId = press.pointerId;
    target.setPointerCapture(pointerId);
    let latest: Value | undefined;
    const move = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      latest = update(moveEvent);
      show(latest);
    };
    const retire = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", release);
      target.removeEventListener("pointercancel", cancel);
      target.removeEventListener("lostpointercapture", cancel);
      retireGesture.current = null;
      show(undefined);
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    };
    const release = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      retire();
      if (latest !== undefined) done(latest);
    };
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === pointerId) retire();
    };
    retireGesture.current = retire;
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", release);
    target.addEventListener("pointercancel", cancel);
    target.addEventListener("lostpointercapture", cancel);
  };

  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (
      model.maximized ||
      model.minimized ||
      retireGesture.current ||
      event.button !== 0 ||
      (event.target as HTMLElement).closest("button")
    )
      return;
    event.preventDefault();
    dispatch({ type: "focus", id: model.id });
    const origin = { pointerX: event.clientX, pointerY: event.clientY, x: model.x, y: model.y };
    follow(
      event,
      (moveEvent) => ({
        x: Math.max(MAXIMIZED_INSET.left, origin.x + moveEvent.clientX - origin.pointerX),
        y: Math.max(MAXIMIZED_INSET.top, origin.y + moveEvent.clientY - origin.pointerY),
      }),
      setMoving,
      ({ x, y }) => dispatch({ type: "move", id: model.id, x, y }),
    );
  };

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (model.maximized || model.minimized || retireGesture.current || event.button !== 0) return;
    event.preventDefault();
    const origin = { pointerX: event.clientX, pointerY: event.clientY, width: model.width, height: model.height };
    follow(
      event,
      (moveEvent) => ({
        width: Math.max(MIN_WINDOW.width, origin.width + moveEvent.clientX - origin.pointerX),
        height: Math.max(MIN_WINDOW.height, origin.height + moveEvent.clientY - origin.pointerY),
      }),
      setSizing,
      ({ width, height }) => dispatch({ type: "resize", id: model.id, width, height }),
    );
  };

  const { title, icon: Icon, lightTitle, fullscreen: fillsScreen } = apps[model.id];
  // An app with the full screen has it in place of 最大化, which only grows the window within the page.
  const grow = fillsScreen
    ? {
        label: fullscreen.full ? "退出全屏" : `全屏显示${title}`,
        icon: fullscreen.full ? <Minimize2 /> : <Maximize2 />,
        act: fullscreen.toggle,
      }
    : {
        label: `${model.maximized ? "还原" : "最大化"}${title}`,
        icon: model.maximized ? <PanelLeftClose /> : <Maximize2 />,
        act: () => dispatch({ type: "maximize", id: model.id }),
      };
  // The dock floats over the bottom of the desktop whenever a window is open,
  // so a maximized window ends above it and keeps its bottom controls reachable.
  const style = model.maximized
    ? { ...MAXIMIZED_INSET, zIndex: model.z }
    : {
        left: model.x,
        top: model.y,
        width: model.width,
        height: model.height,
        ...(moving && { left: moving.x, top: moving.y }),
        ...sizing,
        zIndex: model.z,
      };

  return (
    <section
      ref={frame}
      className={`${styles.appWindow} ${styles[`app-window-${model.id}`] ?? ""} ${model.maximized ? styles.maximized : ""}`}
      hidden={model.minimized}
      style={style}
      {...{ [WINDOW_ID]: model.id }}
      role="dialog"
      aria-label={title}
      onPointerDown={() => dispatch({ type: "focus", id: model.id })}
    >
      {/* A double click on the title bar maximizes and restores, or fills the screen, as on a computer's
          desktop; the button beside it stays the way in for the keyboard. A phone's windows already fill
          the screen. */}
      <div
        className={styles.windowTitlebar}
        onPointerDown={beginDrag}
        onDoubleClick={(event) => {
          if (phoneLayout() || (event.target as HTMLElement).closest("button")) return;
          grow.act();
        }}
      >
        <div className={styles.windowTitle}>
          <span className={`${styles.windowAppIcon}${lightTitle ? ` ${styles.light}` : ""}`}>
            <Icon size={17} />
          </span>
          {title}
        </div>
        <div className={styles.windowActions}>
          <button aria-label={`最小化${title}`} onClick={() => dispatch({ type: "minimize", id: model.id })}>
            <Minus />
          </button>
          <button className={styles.windowMaximize} aria-label={grow.label} onClick={grow.act}>
            {grow.icon}
          </button>
          <button
            className={styles.close}
            aria-label={`关闭${title}`}
            onClick={() => dispatch({ type: "close", id: model.id })}
          >
            <X />
          </button>
        </div>
      </div>
      <div ref={content} className={`${styles.windowContent} ${styles[`window-content-${model.id}`] ?? ""}`}>
        <WindowActiveContext.Provider value={active && !model.minimized}>
          <WindowFullscreenContext.Provider value={fullscreen}>
            <ErrorBoundary FallbackComponent={WindowFailed} onError={logWindowError(model.id)}>
              {children}
            </ErrorBoundary>
          </WindowFullscreenContext.Provider>
        </WindowActiveContext.Provider>
      </div>
      {!model.maximized && (
        <div className={styles.resizeHandle} role="separator" aria-label="调整窗口大小" onPointerDown={beginResize} />
      )}
    </section>
  );
}

const logWindowError = (id: string) => (error: unknown, info: ErrorInfo) =>
  console.error(`A-NAS ${id} window failed`, error, info.componentStack);

// WindowFailed replaces a window whose content threw. Reopening mounts the
// content afresh; the desktop and the other windows keep running. A window
// whose code did not download comes back only with the page.
function WindowFailed({ error, resetErrorBoundary }: FallbackProps) {
  if (error instanceof CodeMissing)
    return (
      <div className={styles.centerState}>
        <CloudOff />
        <h2>这个窗口没有加载出来</h2>
        <p>
          A-NAS 可能刚刚更新过，或网络中断了。
          <br />
          重新载入页面后再打开，其他窗口里没保存的内容会丢失。
        </p>
        <button className="primary" onClick={() => window.location.reload()}>
          重新载入页面
        </button>
      </div>
    );
  return (
    <div className={styles.centerState}>
      <CircleAlert />
      <h2>这个窗口暂时无法显示</h2>
      <p>桌面和其他窗口不受影响，可以重新打开这个窗口。</p>
      <button className="primary" onClick={resetErrorBoundary}>
        重新打开
      </button>
    </div>
  );
}
