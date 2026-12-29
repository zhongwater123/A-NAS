import { FileUp, FolderUp, Upload } from "lucide-react";
import { type ChangeEvent, type Ref, useImperativeHandle, useLayoutEffect, useRef } from "react";

import { watchSession } from "../api/client";
import { type PickedFile, pickedFromInput } from "../lib/pickedFiles";
import styles from "./files.module.css";

type Kind = "files" | "folder";
export interface FilePicker {
  choose: (kind: Kind) => void;
  retire: () => void;
}

// FileUploadControl is the floating upload button and its menu: files, or a
// folder that keeps its structure. The picker stays bound to the visit that
// opened it, including when it opens as a fallback from a failed drop: that
// also works while the button is not shown.
export function FileUploadControl({
  enabled,
  buttonShown,
  menuOpen,
  onMenuOpen,
  onBeforePick,
  onUpload,
  pickerRef,
}: {
  enabled: boolean;
  buttonShown: boolean;
  menuOpen: boolean;
  onMenuOpen: (open: boolean) => void;
  onBeforePick: () => void;
  onUpload: (picked: PickedFile[]) => void;
  pickerRef: Ref<FilePicker>;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const opened = useRef<{ kind: Kind; signedIn: () => boolean; submit: typeof onUpload; retired?: boolean }>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      opened.current = undefined;
    };
  }, []);
  const choose = (kind: Kind) => {
    const input = (kind === "folder" ? folderInputRef : fileInputRef).current;
    if (!input || !enabled) return;
    onBeforePick();
    onMenuOpen(false);
    opened.current = { kind, signedIn: watchSession(), submit: onUpload };
    input.click();
  };
  useImperativeHandle(pickerRef, () => ({
    choose,
    retire: () => {
      if (opened.current) opened.current.retired = true;
    },
  }));
  const chosen = (event: ChangeEvent<HTMLInputElement>, kind: Kind) => {
    const picked = pickedFromInput(event.target.files);
    event.target.value = "";
    const from = opened.current;
    if (!mounted.current || (from && from.kind !== kind)) return;
    opened.current = undefined;
    if (!enabled || (from && (from.retired || !from.signedIn()))) return;
    (from?.submit ?? onUpload)(picked);
  };
  return (
    <div className={styles.fileUploadControl}>
      {menuOpen && (
        <>
          <div className={styles.fileUploadScrim} onPointerDown={() => onMenuOpen(false)} />
          <div className={styles.fileUploadMenu} role="menu" aria-label="上传">
            <button role="menuitem" onClick={() => choose("files")}>
              <FileUp />
              <span>
                <strong>上传文件</strong>
                <small>可多选</small>
              </span>
            </button>
            <button role="menuitem" onClick={() => choose("folder")}>
              <FolderUp />
              <span>
                <strong>上传文件夹</strong>
                <small>保留文件夹结构</small>
              </span>
            </button>
            <p>也可以把文件或文件夹直接拖进来</p>
          </div>
        </>
      )}
      {buttonShown && (
        <button
          className={styles.fileFloatingUpload}
          aria-label="上传到当前目录"
          title="上传到当前目录"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!enabled}
          onClick={() => onMenuOpen(!menuOpen)}
        >
          <Upload />
        </button>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        aria-label="选择要上传的文件"
        onChange={(event) => chosen(event, "files")}
      />
      <input
        ref={(element) => {
          folderInputRef.current = element;
          element?.setAttribute("webkitdirectory", "");
        }}
        type="file"
        multiple
        hidden
        aria-label="选择要上传的文件夹"
        onChange={(event) => chosen(event, "folder")}
      />
    </div>
  );
}
