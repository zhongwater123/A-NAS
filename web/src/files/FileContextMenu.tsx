import {
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  FolderOpen,
  FolderPlus,
  History,
  Pencil,
  Pin,
  RefreshCw,
  Scissors,
  Share2,
  Trash2,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";

import type { FileEntry } from "../api.generated";
import { MenuAt, MenuItem } from "../ui/Menu";
import { FileCommands } from "./FileToolbar";
import styles from "./files.module.css";
import { FileBrowserItem, isViewable, othersSpace, SelectionCommands } from "./model";

export type FileContextMenuState = { x: number; y: number; item?: FileBrowserItem; trigger?: HTMLElement };

// FileContextMenu is the right-click menu: on an item it offers what the
// toolbar does with the selection; on empty space, a new folder, paste and
// refresh. Choosing anything closes it.
export function FileContextMenu({
  menu,
  viewing,
  can,
  commands,
  canCreate,
  canRefresh,
  canRemove,
  onOpen,
  onDownload,
  onCreateDirectory,
  onRefresh,
  onClose,
  returnFocus,
}: {
  menu?: FileContextMenuState;
  viewing: boolean;
  can: SelectionCommands;
  commands: FileCommands;
  canCreate: boolean;
  canRefresh: boolean;
  canRemove: boolean;
  onOpen: (item: FileBrowserItem) => void;
  onDownload: (entries: FileEntry[]) => void;
  onCreateDirectory: () => void;
  onRefresh: () => void;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const item = menu?.item;
  const file = item?.entry?.kind === "file" ? item.entry : undefined;
  return (
    <MenuAt
      at={menu ?? null}
      label="文件操作"
      className={styles.fileContextMenu}
      vnasPrivate={viewing ? othersSpace : undefined}
      onClose={onClose}
      returnFocus={returnFocus}
      leaveOnTab
    >
      {item ? (
        <>
          <MenuItem disabled={Boolean(item.planned)} onSelect={() => onOpen(item)}>
            {file ? isViewable(item.name) ? <Eye /> : <Download /> : <FolderOpen />}
            <span>{file && isViewable(item.name) ? "预览" : file && can.entries.length <= 1 ? "下载" : "打开"}</span>
          </MenuItem>
          {file && isViewable(item.name) && can.entries.length <= 1 && (
            <MenuItem onSelect={() => onDownload([file])}>
              <Download />
              <span>下载</span>
            </MenuItem>
          )}
          {can.download && can.archive && (
            <MenuItem onSelect={commands.download}>
              <Download />
              <span>{can.entries.length > 1 ? `打包下载 ${can.entries.length} 项` : "打包下载"}</span>
              <kbd>ZIP</kbd>
            </MenuItem>
          )}
          <DropdownMenu.Separator />
          <MenuItem disabled={!can.mutate} onSelect={commands.share}>
            <Share2 />
            <span>分享给成员</span>
          </MenuItem>
          <MenuItem disabled={!can.mutate} onSelect={commands.cut}>
            <Scissors />
            <span>剪切</span>
            <kbd>Ctrl+X</kbd>
          </MenuItem>
          <MenuItem disabled={!can.mutate} onSelect={commands.copy}>
            <Copy />
            <span>复制</span>
            <kbd>Ctrl+C</kbd>
          </MenuItem>
          <MenuItem disabled={!can.rename} onSelect={commands.rename}>
            <Pencil />
            <span>重命名</span>
          </MenuItem>
          {can.versions && (
            <MenuItem onSelect={commands.versions}>
              <History />
              <span>历史版本</span>
            </MenuItem>
          )}
          {can.folders.length > 0 && (
            <MenuItem disabled={!can.pin} onSelect={commands.pin}>
              <Pin />
              <span>{can.allPinned ? "取消置顶" : "置顶文件夹"}</span>
            </MenuItem>
          )}
          <DropdownMenu.Separator />
          <MenuItem className={styles.danger} disabled={!canRemove} onSelect={commands.remove}>
            <Trash2 />
            <span>移到回收站</span>
          </MenuItem>
        </>
      ) : (
        <>
          <MenuItem disabled={!canCreate} onSelect={onCreateDirectory}>
            <FolderPlus />
            <span>新建文件夹</span>
          </MenuItem>
          <MenuItem disabled={!can.paste} onSelect={commands.paste}>
            <ClipboardPaste />
            <span>粘贴</span>
            <kbd>Ctrl+V</kbd>
          </MenuItem>
          <DropdownMenu.Separator />
          <MenuItem disabled={!canRefresh} onSelect={onRefresh}>
            <RefreshCw />
            <span>刷新</span>
          </MenuItem>
        </>
      )}
    </MenuAt>
  );
}
