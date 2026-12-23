import { CircleAlert } from "lucide-react";
import { Dialog } from "radix-ui";
import { useRef } from "react";

import type { DropIssue, FolderDropScan } from "./droppedFiles";
import styles from "./files.module.css";

function issueText(issue: DropIssue) {
  switch (issue.kind) {
    case "file":
      return "文件：" + issue.path.join("/");
    case "folder":
      return "未能完整读取的文件夹：" + issue.path.join("/");
    case "item":
      return issue.path
        ? "未识别的项目：" + issue.path.join("/")
        : issue.position
          ? "第 " + issue.position + " 个拖入项目（浏览器未提供文件）"
          : "浏览器没有提供可读取的拖入项目";
  }
}

export function FileDropReview({
  scan,
  destination,
  onCancel,
  onConfirm,
  onPick,
}: {
  scan: FolderDropScan;
  destination: string;
  onCancel: () => void;
  onConfirm: () => void;
  onPick: (kind: "files" | "folder") => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const hasFiles = scan.files.length > 0;
  const hasUnlisted = scan.issues.some((issue) => issue.kind !== "file");

  return (
    <Dialog.Root open modal={false} onOpenChange={(open) => !open && onCancel()}>
      <div className={styles.fileDialogBackdrop}>
        <Dialog.Content
          ref={content}
          role="alertdialog"
          className={`${styles.fileConfirmDialog} ${styles.fileDropReview}`}
          data-vnas-private="尚未上传的本地文件"
          onInteractOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            const pressedIn = event.target instanceof Element ? event.target.closest("[role$=dialog]") : null;
            if (pressedIn && !pressedIn.contains(content.current)) event.preventDefault();
          }}
        >
          <span className={styles.fileConfirmIcon}>
            <CircleAlert />
          </span>
          <div>
            <Dialog.Title asChild>
              <h3>{hasFiles ? "部分拖入项目未能读取" : "未能读取拖入的文件"}</h3>
            </Dialog.Title>
            <Dialog.Description asChild>
              <p>{hasFiles ? `已读出 ${scan.files.length} 个文件。` : "没有读出可上传的文件。"}尚未加入上传队列。</p>
            </Dialog.Description>
            <p>上传目标：{destination}</p>
          </div>
          <div className={styles.fileDropDetails}>
            {hasUnlisted && <p>可能还有未列出的文件，数量未知；这些文件不会上传。</p>}
            <details open>
              <summary>未能完整读取的项目（{scan.issues.length}）</summary>
              <ul>
                {scan.issues.map((issue, index) => (
                  <li key={`${index}:${issueText(issue)}`}>{issueText(issue)}</li>
                ))}
              </ul>
            </details>
            <p>也可以重新选择文件或文件夹，本次读取结果不会加入队列。</p>
            <div className={styles.fileConfirmActions}>
              <button type="button" onClick={() => onPick("files")}>
                改用文件选择器
              </button>
              <button type="button" onClick={() => onPick("folder")}>
                改用文件夹选择器
              </button>
            </div>
          </div>
          <div className={styles.fileConfirmActions}>
            <Dialog.Close type="button" ref={cancel}>
              取消
            </Dialog.Close>
            {hasFiles && (
              <button type="button" className="primary" onClick={onConfirm}>
                仅上传已读出的文件
              </button>
            )}
          </div>
        </Dialog.Content>
      </div>
    </Dialog.Root>
  );
}
