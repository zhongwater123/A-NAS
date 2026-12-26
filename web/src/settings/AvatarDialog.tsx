import { ArrowLeft, ImagePlus, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useState } from "react";
import Cropper, { type Area } from "react-easy-crop";

import type { User } from "../api.generated";
import { uploadAvatar } from "../auth/api";
import { ImageSources } from "./ImageSources";
import { Banner, messageOf } from "./parts";
import styles from "./settings.module.css";
import { type PickedImage, useImageDraft } from "./useImageDraft";
import { useImagePickerDialog } from "./useImagePickerDialog";

// AvatarDialog lets the user pick a picture from this computer, from their
// NAS files or from the photo library, crop it to a circle and save it. The
// page sends a 512 px square; the server turns it into the 256 px JPEG every
// page loads, so the original never travels again.

// The upload is the small cropped square.
const croppedEdge = 512;

export function AvatarDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (user: User) => void }) {
  const [saving, setSaving] = useState(false);

  const close = useCallback(() => {
    if (!saving) onClose();
  }, [saving, onClose]);
  const { dialog, onKeyDown, beforePreview, beforeReselect } = useImagePickerDialog(close);
  const { picked, opening, error, setError, open, reset } = useImageDraft(beforePreview);

  const save = async (pixels: Area) => {
    if (!picked) return;
    setSaving(true);
    setError("");
    try {
      onSaved(await uploadAvatar(await cropToJPEG(picked.image, pixels)));
    } catch (caught) {
      setError(messageOf(caught));
      setSaving(false);
    }
  };

  return (
    <div
      className={styles.setDialogLayer}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      {/* The dialog owns Escape from its focused descendants. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={dialog}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={`${styles.setDialog} ${styles.avd}`}
        role="dialog"
        aria-modal="true"
        aria-label="更换头像"
      >
        <header className={styles.avdHead}>
          {picked ? (
            <button
              className={styles.setIconBtn}
              aria-label="重新选择图片"
              onClick={() => {
                beforeReselect();
                reset();
              }}
              disabled={saving}
            >
              <ArrowLeft />
            </button>
          ) : (
            <span className={`${styles.setTile} ${styles.accent} ${styles.lg}`}>
              <ImagePlus />
            </span>
          )}
          <div>
            <h3>{picked ? "调整头像" : "更换头像"}</h3>
            <p>
              {picked
                ? "拖动照片调整位置，滚动或拖动滑块缩放。"
                : "选择一张照片，下一步裁成圆形。保存后会压缩成小图，打开页面时不会加载原图。"}
            </p>
          </div>
          <button className={styles.setIconBtn} aria-label="关闭" onClick={close} disabled={saving}>
            <X />
          </button>
        </header>
        {error && (
          <div className={styles.avdBanner}>
            <Banner tone="error">{error}</Banner>
          </div>
        )}
        {picked ? (
          <CropStage picked={picked} saving={saving} onCancel={close} onSave={(pixels) => void save(pixels)} />
        ) : (
          <ImageSources
            dialog={dialog}
            opening={opening}
            onPick={(url, revoke) => void open(url, revoke)}
            onClearError={() => setError("")}
            onReject={reset}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------- Crop

function CropStage({
  picked,
  saving,
  onCancel,
  onSave,
}: {
  picked: PickedImage;
  saving: boolean;
  onCancel: () => void;
  onSave: (pixels: Area) => void;
}) {
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [area, setArea] = useState<Area>();
  const [pixels, setPixels] = useState<Area>();
  return (
    <>
      <div className={styles.avdCrop}>
        <div className={styles.avdCropArea}>
          <Cropper
            image={picked.url}
            crop={crop}
            zoom={zoom}
            minZoom={1}
            maxZoom={5}
            zoomSpeed={0.25}
            aspect={1}
            cropShape="round"
            classes={{ cropAreaClassName: styles.avdCropFrame }}
            showGrid={false}
            objectFit="contain"
            onCropChange={setCrop}
            onZoomChange={setZoom}
            onCropComplete={(next, nextPixels) => {
              setArea(next);
              setPixels(nextPixels);
            }}
          />
        </div>
        <aside className={styles.avdSide}>
          <h4>预览</h4>
          <div className={styles.avdPreviews}>
            {[80, 40, 28].map((size) => (
              <Preview key={size} picked={picked} area={area} size={size} />
            ))}
          </div>
          <label className={styles.avdZoom}>
            <ZoomOut aria-hidden="true" />
            <input
              type="range"
              min={1}
              max={5}
              step={0.01}
              value={zoom}
              aria-label="缩放"
              onChange={(event) => setZoom(Number(event.target.value))}
            />
            <ZoomIn aria-hidden="true" />
          </label>
        </aside>
      </div>
      <footer className={styles.avdFoot}>
        <button className={styles.setBtn} onClick={onCancel} disabled={saving}>
          取消
        </button>
        <button
          className={`${styles.setBtn} primary`}
          onClick={() => pixels && onSave(pixels)}
          disabled={saving || !pixels}
        >
          {saving ? "正在保存…" : "保存头像"}
        </button>
      </footer>
    </>
  );
}

// Preview draws the chosen square at one of the sizes avatars appear in.
function Preview({ picked, area, size }: { picked: PickedImage; area?: Area; size: number }) {
  if (!area || area.width <= 0 || area.height <= 0)
    return <span className={styles.avdPreview} style={{ width: size, height: size }} />;
  const width = (size * 100) / area.width;
  const height = (size * 100) / area.height;
  return (
    <span className={styles.avdPreview} style={{ width: size, height: size }}>
      <img
        src={picked.url}
        alt=""
        style={{ width, height, left: (-area.x / 100) * width, top: (-area.y / 100) * height }}
      />
    </span>
  );
}

// cropToJPEG draws the chosen square at no more than 512 px on white, so a
// transparent PNG does not turn black.
export function cropToJPEG(image: HTMLImageElement, pixels: Area): Promise<Blob> {
  const edge = Math.max(1, Math.min(croppedEdge, Math.round(pixels.width)));
  const canvas = document.createElement("canvas");
  canvas.width = edge;
  canvas.height = edge;
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("无法处理图片"));
  context.fillStyle = "#fff";
  context.fillRect(0, 0, edge, edge);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, pixels.x, pixels.y, pixels.width, pixels.height, 0, 0, edge, edge);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("无法处理图片"))), "image/jpeg", 0.92),
  );
}
