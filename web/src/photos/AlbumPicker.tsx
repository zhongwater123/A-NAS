import { FolderPlus, Images, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { FormEvent, useEffect, useEffectEvent, useState } from "react";

import { composing } from "../lib/keys";
import feedbackStyles from "../ui/feedback.module.css";
import { useReturnFocus } from "../ui/useReturnFocus";
import { listAlbums, type PhotoAlbum, type PhotoAsset, type PhotoLibrary, thumbnailURL } from "./api";
import { assetsLabel, type Caller, canEditAlbum, libraryName, ownLibrary, sharedLibrary } from "./model";
import styles from "./photos.module.css";

interface Props {
  caller: Caller;
  assets: PhotoAsset[];
  onPick: (album: PhotoAlbum) => void;
  onCreate: (library: PhotoLibrary, name: string) => void;
  onClose: () => void;
}

// AlbumPicker chooses the album photos join: one of their own library, or
// one of the caller's other library, which copies them there first.
export function AlbumPicker({ caller, assets, onPick, onCreate, onClose }: Props) {
  const home = new Set(assets.map((asset) => asset.libraryId));
  const libraries = [ownLibrary(caller), sharedLibrary(caller)]
    .filter((library): library is PhotoLibrary => Boolean(library))
    .sort((a, b) => Number(home.has(b.id)) - Number(home.has(a.id)));
  const [albums, setAlbums] = useState<Map<string, PhotoAlbum[]>>();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const returnFocus = useReturnFocus();
  // The albums are those of the libraries the picker opened with.
  const loadAlbums = useEffectEvent(() =>
    Promise.all(libraries.map(async (library) => [library.id, await listAlbums(library.id).catch(() => [])] as const)),
  );
  useEffect(() => {
    let live = true;
    void loadAlbums().then((lists) => {
      if (live) setAlbums(new Map(lists));
    });
    return () => {
      live = false;
    };
  }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() && libraries[0]) onCreate(libraries[0], name.trim());
  };
  const copies = (library: PhotoLibrary) => assets.some((asset) => asset.libraryId !== library.id);

  return (
    <Dialog.Root open modal={false} onOpenChange={(open) => !open && onClose()}>
      <div
        className={feedbackStyles.phDialogBackdrop}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <Dialog.Content
          className={`${feedbackStyles.phDialog} ${styles.phPicker}`}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (composing(event)) event.preventDefault();
          }}
          onCloseAutoFocus={returnFocus}
        >
          <header>
            <Dialog.Title asChild>
              <h3>加入相册</h3>
            </Dialog.Title>
            <small>{assetsLabel(assets)}</small>
            <Dialog.Close className={feedbackStyles.phDialogClose} aria-label="关闭">
              <X />
            </Dialog.Close>
          </header>
          {albums === undefined ? (
            <div className={styles.phLoading}>
              <span className={styles.phSpinner} />
            </div>
          ) : (
            <div className={styles.phPickerList}>
              {libraries.map((library) => {
                const editable = (albums.get(library.id) ?? []).filter((album) => canEditAlbum(caller, album));
                return (
                  <section key={library.id}>
                    <h4>
                      <span>{libraryName(caller, library)}</span>
                      {copies(library) && <small>照片会先复制到{libraryName(caller, library)}</small>}
                    </h4>
                    {editable.map((album) => (
                      <button
                        type="button"
                        key={album.id}
                        className={styles.phPickerItem}
                        onClick={() => onPick(album)}
                      >
                        <span className={styles.phAlbumThumb}>
                          {album.coverId ? <img src={thumbnailURL(album.coverId)} alt="" /> : <Images />}
                        </span>
                        <span>{album.name}</span>
                        <small>{album.photos} 张</small>
                      </button>
                    ))}
                    {!editable.length && <p className={styles.phMuted}>还没有你可以编辑的相册</p>}
                  </section>
                );
              })}
            </div>
          )}
          {libraries[0] &&
            (creating ? (
              <form className={styles.phPickerNew} onSubmit={submit}>
                <input
                  autoFocus
                  aria-label="新相册名称"
                  placeholder={`在${libraryName(caller, libraries[0])}新建相册`}
                  maxLength={100}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
                <button type="submit" className="primary" disabled={!name.trim()}>
                  创建并加入
                </button>
              </form>
            ) : (
              <button type="button" className={styles.phPickerCreate} onClick={() => setCreating(true)}>
                <FolderPlus />
                新建相册
              </button>
            ))}
        </Dialog.Content>
      </div>
    </Dialog.Root>
  );
}
