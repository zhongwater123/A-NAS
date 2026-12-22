import {
  ChevronRight,
  Disc3,
  Heart,
  HeartOff,
  Info,
  ListEnd,
  ListPlus,
  ListStart,
  Mic2,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { type ReactNode, useRef } from "react";

import { MenuAt, MenuItem } from "../ui/Menu";
import { MenuSub } from "../ui/MenuSub";
import { type MenuTarget, MusicReadNotice, type TrackMenuOrigin, useMusic } from "./context";
import { artistKey, artistsOf } from "./library";
import styles from "./music.module.css";

export interface MenuState {
  x: number;
  y: number;
  target: MenuTarget;
  keyboardOrigin?: TrackMenuOrigin;
}

interface Props {
  menu: MenuState | undefined;
  onClose: () => void;
  onRemoveFromPlaylist: (playlistId: string, positions: number[]) => void;
  onInfo: (trackId: string, action: EventTarget | null) => void;
}

// TrackMenu is the context menu of songs: play, queue, playlists, favorites
// and where a song lives.
export function TrackMenu({ menu, onClose, onRemoveFromPlaylist, onInfo }: Props) {
  const music = useMusic();
  const infoMenu = useRef<MenuState>(undefined);
  const { ids = [], playlist } = menu?.target ?? {};
  const single = ids.length === 1 ? music.index.byId.get(ids[0]) : undefined;
  const allFavorite = ids.every((id) => music.favorites.has(id));
  const item = (icon: ReactNode, label: string, run: () => void, danger = false) => (
    <MenuItem asButton className={danger ? styles.danger : ""} onSelect={run}>
      {icon}
      <span>{label}</span>
    </MenuItem>
  );

  // Keep the closed Radix root mounted so the keyboard event that opens it
  // is observed by the same menu instance.
  return (
    <MenuAt
      at={menu ?? null}
      label="歌曲菜单"
      className={styles.muMenu}
      onClose={onClose}
      returnFocus={() => {
        // A choice that opened a dialog has put the focus there.
        const focused = document.activeElement;
        if (focused && focused !== document.body && !focused.closest("[role=menu]")) return;
        if (infoMenu.current !== menu) menu?.keyboardOrigin?.restoreFocus();
      }}
      leaveOnTab={Boolean(menu?.keyboardOrigin)}
    >
      {ids.length > 1 && <p className={styles.muMenuTitle}>已选 {ids.length} 首歌曲</p>}
      {item(<Play />, "播放", () => music.player.play(ids, 0))}
      {item(<ListStart />, "下一首播放", () => music.player.playNext(ids))}
      {item(<ListEnd />, "添加到播放队列", () => music.player.enqueue(ids))}
      <MenuSub
        className={`${styles.muMenu} ${styles.muSubmenu}`}
        trigger={
          <>
            <ListPlus />
            <span>添加到歌单</span>
            <ChevronRight className={styles.muMenuChevron} />
          </>
        }
      >
        {music.playlistsPending ? (
          <MusicReadNotice name="歌单" read={music.playlistsPending} inMenu />
        ) : (
          <>
            {item(<Plus />, "新建歌单…", () => music.addToPlaylist(undefined, ids))}
            {music.playlists.length > 0 && <hr />}
            <div className={styles.muSubmenuList}>
              {music.playlists.map((list) => (
                <MenuItem asButton key={list.id} onSelect={() => music.addToPlaylist(list.id, ids)}>
                  <span>{list.name}</span>
                  <small>{list.trackIds.length}</small>
                </MenuItem>
              ))}
            </div>
          </>
        )}
      </MenuSub>
      <hr />
      {music.favoritesReady &&
        item(
          allFavorite ? <HeartOff /> : <Heart />,
          allFavorite ? "取消收藏" : ids.length > 1 ? `收藏这 ${ids.length} 首` : "收藏",
          () => music.markFavorites(ids, !allFavorite),
        )}
      {single && <hr />}
      {single && item(<Disc3 />, "查看专辑", () => music.open({ kind: "album", id: single.albumId }))}
      {single && item(<Mic2 />, "查看歌手", () => music.open({ kind: "artist", key: artistKey(artistsOf(single)[0]) }))}
      {single && (
        <MenuItem
          asButton
          onSelect={(event) => {
            // This action hands focus to a second surface instead of the list.
            infoMenu.current = menu;
            onInfo(single.id, event.target);
          }}
        >
          <Info />
          <span>歌曲信息</span>
        </MenuItem>
      )}
      {playlist && <hr />}
      {playlist &&
        item(
          <Trash2 />,
          "从歌单移除",
          () => {
            // The list may have changed under the menu, and with it the positions.
            if (menu?.keyboardOrigin && !menu.keyboardOrigin.isCurrent()) return;
            menu?.keyboardOrigin?.allowFocusAfterPlaylistRemoval?.();
            onRemoveFromPlaylist(playlist.id, playlist.positions);
          },
          true,
        )}
    </MenuAt>
  );
}
