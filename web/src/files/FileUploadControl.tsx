import { FileUp, FolderUp, Upload } from "lucide-react";
import { type ChangeEvent, type Ref, useImperativeHandle, useLayoutEffect, useRef } from "react";

import { watchSession } from "../api/client";
import { type PickedFile, pickedFromInput } from "../lib/pickedFiles";
import { Menu, MenuItem } from "../ui/Menu";
import styles from "./files.module.css";

type Kind = "files" | "folder";
export interface FilePicker {
  choose: (kind: Kind) => void;
  retire: () => void;
}

// FileUploadControl is the floating upload button and its menu: files, or a
// folder that keeps its structure. The picker stays bound to the visit that
// opened it, including when it opens as a fallback from a failed drop.
export function FileUploadControl({
  enabled,
  menuOpen,
  onMenuOpen,
  onBeforePick,
  onUpload,
  pickerRef,
  returnFocus = true,
}: {
  enabled: boolean;
  menuOpen: boolean;
  onMenuOpen: (open: boolean) => void;
  onBeforePick: () => void;
  onUpload: (picked: PickedFile[]) => void;
  pickerRef: Ref<FilePicker>;
  returnFocus?: boolean;
}) {
  const scrimRef = useRef<HTMLButtonElement>(null);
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
        <button
          type="button"
          ref={scrimRef}
          tabIndex={-1}
          aria-label="关闭上传菜单"
          className={styles.fileUploadScrim}
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onMenuOpen(false);
          }}
        />
      )}
      <Menu
        label="上传到当前目录"
        title="上传到当前目录"
        contentLabel="上传"
        trigger={<Upload />}
        triggerClassName={styles.fileFloatingUpload}
        className={styles.fileUploadMenu}
        side="top"
        align="end"
        disabled={!enabled}
        open={menuOpen}
        onOpenChange={onMenuOpen}
        onPointerDownOutside={(event) => {
          if (event.detail.originalEvent.target === scrimRef.current) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (!returnFocus || !enabled) event.preventDefault();
        }}
      >
        <MenuItem onSelect={() => choose("files")}>
          <FileUp />
          <span>
            <strong>上传文件</strong>
            <small>可多选</small>
          </span>
        </MenuItem>
        <MenuItem onSelect={() => choose("folder")}>
          <FolderUp />
          <span>
            <strong>上传文件夹</strong>
            <small>保留文件夹结构</small>
          </span>
        </MenuItem>
        <p>也可以把文件或文件夹直接拖进来</p>
      </Menu>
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
