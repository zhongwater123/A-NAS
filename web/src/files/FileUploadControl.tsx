import { FileUp, FolderUp, Upload } from "lucide-react";
import { useRef, useState } from "react";

import { PickedFile, pickedFromInput } from "../lib/pickedFiles";
import { Menu, MenuItem } from "../ui/Menu";
import styles from "./files.module.css";

// FileUploadControl is the floating upload button and its menu: files, or a
// folder that keeps its structure.
export function FileUploadControl({ onUpload }: { onUpload: (picked: PickedFile[]) => void }) {
  const [open, setOpen] = useState(false);
  const scrimRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  return (
    <div className={styles.fileUploadControl}>
      {open && (
        <button
          type="button"
          ref={scrimRef}
          tabIndex={-1}
          aria-label="关闭上传菜单"
          className={styles.fileUploadScrim}
          onPointerDown={(event) => {
            event.preventDefault();
          }}
          onClick={(event) => {
            event.stopPropagation();
            setOpen(false);
          }}
        />
      )}
      <Menu
        label="上传到当前目录"
        title="上传到当前目录"
        trigger={<Upload />}
        triggerClassName={styles.fileFloatingUpload}
        className={styles.fileUploadMenu}
        side="top"
        align="end"
        open={open}
        onOpenChange={setOpen}
        onPointerDownOutside={(event) => {
          if (event.detail.originalEvent.target === scrimRef.current) event.preventDefault();
        }}
      >
        <MenuItem onSelect={() => fileInputRef.current?.click()}>
          <FileUp />
          <span>
            <strong>上传文件</strong>
            <small>可多选</small>
          </span>
        </MenuItem>
        <MenuItem onSelect={() => folderInputRef.current?.click()}>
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
        onChange={(event) => {
          onUpload(pickedFromInput(event.target.files));
          event.target.value = "";
        }}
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
        onChange={(event) => {
          onUpload(pickedFromInput(event.target.files));
          event.target.value = "";
        }}
      />
    </div>
  );
}
