"""The memories' per-photo signals the Worker computes (docs/architecture/photo-memories.md#回忆信号).

From the enlarged input the object detector reads (upright JPEG, long edge
1600 px):

- S1 sharpness: the variance of the Laplacian over the whole picture, the
  largest among 4 x 4 tiles, and the largest inside a face box at least
  MIN_FACE px wide; exposure: mean brightness and the shares of blown (>= 250)
  and crushed (<= 5) pixels. Exactly the offline experiment's definitions
  (ai/eval/memories_signals.py), which a test checks;
- a 64-bit perceptual hash (DCT of a 32 x 32 greyscale), for near copies;
- S7's two dedicated nudity classifiers, P(nsfw) each, when installed;
- S4's eye-blink score of each face box, the smaller of MediaPipe's
  eyeBlinkLeft and eyeBlinkRight, when the face landmarker is installed.

The pixel signals need only NumPy and Pillow; each model is optional, and a
signal whose model is missing is null (D2), never 0. Only the real classes
import their runtimes, as in providers.
"""

import hashlib
import importlib.metadata
import io
import math
import struct

from anas_ai import providers

EDGE = 1600
GRID = 4
BLOWN = 250
CRUSHED = 5
MIN_FACE = 64
HASH_SIDE = 32
HASH_BITS = 8
# The face crop the landmarker reads: the box widened by this much on each
# side, so the whole face and some of the head are in it.
BLINK_MARGIN = 0.25
MAX_SIGNAL_FACES = 64
PIXELS_VERSION = f"pixels-v1@{EDGE}"


def grey(data, edge=EDGE):
    """The picture as float64 luminance (ITU-R 601), upright, its long edge at most edge (Lanczos)."""
    import numpy
    from PIL import Image, ImageOps

    try:
        with Image.open(io.BytesIO(data)) as opened:
            image = ImageOps.exif_transpose(opened)
            if max(image.size) > edge:
                scale = edge / max(image.size)
                image = image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))),
                                     Image.Resampling.LANCZOS)
            return numpy.asarray(image.convert("L"), dtype=numpy.float64)
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise providers.InvalidInput(f"not an image: {error}") from error


def laplacian(image):
    """cv2.Laplacian(img, cv2.CV_64F) with ksize 1 and BORDER_REFLECT_101."""
    import numpy

    padded = numpy.pad(image, 1, mode="reflect")
    return (padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:]
            - 4 * padded[1:-1, 1:-1])


def tile_sharpness(response, grid=GRID):
    height, width = response.shape
    ys = [round(height * i / grid) for i in range(grid + 1)]
    xs = [round(width * i / grid) for i in range(grid + 1)]
    values = [response[ys[r]:ys[r + 1], xs[c]:xs[c + 1]].var()
              for r in range(grid) for c in range(grid) if ys[r + 1] > ys[r] and xs[c + 1] > xs[c]]
    return float(max(values))


def pixel_boxes(faces, width, height):
    """Face boxes as fractions [x0, y0, x1, y1] to (x, y, w, h) in pixels."""
    return [(x0 * width, y0 * height, (x1 - x0) * width, (y1 - y0) * height) for x0, y0, x1, y1 in faces]


def face_sharpness(response, boxes, min_width=MIN_FACE):
    """The largest variance of the Laplacian inside a box at least min_width wide, None without one."""
    height, width = response.shape
    values = []
    for x, y, w, h in boxes:
        if w < min_width:
            continue
        x0, y0 = max(0, int(x)), max(0, int(y))
        x1, y1 = min(width, math.ceil(x + w)), min(height, math.ceil(y + h))
        if x1 - x0 >= 2 and y1 - y0 >= 2:
            values.append(response[y0:y1, x0:x1].var())
    return float(max(values)) if values else None


def perceptual_hash(image):
    """pHash as imagehash computes it: the 8 x 8 lowest frequencies of a 32 x
    32 greyscale's DCT-II, each bit set when above their median; 16 hex digits."""
    import numpy
    from PIL import Image

    small = Image.fromarray(image.clip(0, 255).astype(numpy.uint8)).resize((HASH_SIDE, HASH_SIDE),
                                                                          Image.Resampling.LANCZOS)
    pixels = numpy.asarray(small, dtype=numpy.float64)
    n = numpy.arange(HASH_SIDE)
    basis = 2 * numpy.cos(numpy.pi * numpy.outer(n, 2 * n + 1) / (2 * HASH_SIDE))
    low = (basis @ pixels @ basis.T)[:HASH_BITS, :HASH_BITS]
    bits = (low > numpy.median(low)).flatten()
    return f"{int(''.join('1' if bit else '0' for bit in bits), 2):016x}"


def pixel_signals(data, faces=()):
    """The S1 values and the hash of one image; faces are boxes as fractions."""
    image = grey(data)
    response = laplacian(image)
    height, width = image.shape
    return {
        "sharpness": float(response.var()),
        "sharpnessTiles": tile_sharpness(response),
        "sharpnessFace": face_sharpness(response, pixel_boxes(faces, width, height)),
        "brightness": float(image.mean()),
        "clippedHigh": float((image >= BLOWN).mean()),
        "clippedLow": float((image <= CRUSHED).mean()),
        "phash": perceptual_hash(image),
    }


def valid_faces(faces):
    """Whether faces is at most MAX_SIGNAL_FACES boxes [x0, y0, x1, y1] of ordered fractions."""
    if not isinstance(faces, list) or len(faces) > MAX_SIGNAL_FACES:
        return False
    for box in faces:
        if (not isinstance(box, list) or len(box) != 4
                or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= 1 for v in box)
                or box[0] > box[2] or box[1] > box[3]):
            return False
    return True


def classifier_input(image, size, resample, crop):
    """A PIL image as torchvision's Resize and CenterCrop make it: with crop,
    the short side to size (the long one int(size * long / short)) and the
    centre size x size; without, size x size."""
    from PIL import Image

    method = Image.Resampling.BICUBIC if resample == "bicubic" else Image.Resampling.BILINEAR
    if not crop:
        return image.resize((size, size), method)
    width, height = image.size
    if width <= height:
        width, height = size, int(size * height / width)
    else:
        width, height = int(size * width / height), size
    image = image.resize((width, height), method)
    left, top = round((width - size) / 2.0), round((height - size) / 2.0)
    return image.crop((left, top, left + size, top + size))


class NsfwClassifier:
    """One image classifier exported to ONNX whose softmax gives P(nsfw) at the
    manifest's nsfw.index. Its input is the offline experiment's
    (eval.memories_nsfw.load): with nsfw.crop, the short side resized to
    nsfw.size and the centre cut square (torchvision's Resize(size) and
    CenterCrop); without, resized to size x size; RGB scaled to [-1, 1]."""

    def __init__(self, model_path, manifest_path, threads=None):
        manifest = providers.verify_model(model_path, manifest_path)
        nsfw = manifest.get("nsfw")
        if (manifest.get("kind") != "nsfw-classifier" or not isinstance(nsfw, dict)
                or nsfw.get("resample") not in ("bicubic", "bilinear")):
            raise providers.Unavailable(f"{manifest_path} is not an nsfw-classifier manifest")
        try:
            runtime = "ort-" + importlib.metadata.version("onnxruntime")
        except importlib.metadata.PackageNotFoundError as error:
            raise providers.Unavailable("the AI runtime has no ONNX Runtime") from error
        self.name = manifest["name"]
        self.size, self.index, self.resample = int(nsfw["size"]), int(nsfw["index"]), nsfw["resample"]
        self.crop = bool(nsfw.get("crop"))
        self._path = model_path
        self._session = None
        self.memory = manifest["memoryBytes"]
        self.threads = threads or providers.inference_threads()
        self.model = f"{manifest['name']}@{manifest['sha256'][:12]}+{runtime}"

    def score(self, data, run):
        import numpy
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(data)) as opened:
            image = classifier_input(ImageOps.exif_transpose(opened).convert("RGB"), self.size, self.resample,
                                     self.crop)
            pixels = (numpy.asarray(image, dtype=numpy.float32) / 255 - 0.5) / 0.5
        batch = pixels.transpose(2, 0, 1)[None]
        session = self._load()
        try:
            logits = session.run(None, {session.get_inputs()[0].name: batch}, run)[0][0]
        except Exception:  # pylint: disable=broad-except
            if not run.terminate:
                raise
            raise providers.Cancelled() from None
        exp = numpy.exp(logits - logits.max())
        return float(exp[self.index] / exp.sum())

    def release(self):
        self._session = None

    def _load(self):
        if self._session is None:
            import onnxruntime

            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = self.threads
            options.inter_op_num_threads = 1
            options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            self._session = onnxruntime.InferenceSession(self._path, options, providers=["CPUExecutionProvider"])
        return self._session


class BlinkLandmarker:
    """MediaPipe's face landmarker with blendshapes, run on each face box's crop."""

    def __init__(self, model_path, manifest_path):
        manifest = providers.verify_model(model_path, manifest_path)
        if manifest.get("kind") != "face-landmarker":
            raise providers.Unavailable(f"{manifest_path} is not a face-landmarker manifest")
        try:
            import mediapipe
        except ImportError as error:
            raise providers.Unavailable(f"the AI runtime cannot load MediaPipe: {error}") from error
        self._path = model_path
        self._landmarker = None
        self.memory = manifest["memoryBytes"]
        self.model = f"{manifest['name']}@{manifest['sha256'][:12]}+mediapipe-{mediapipe.__version__}+m{BLINK_MARGIN:g}"

    def blinks(self, data, faces, run, min_width=MIN_FACE):
        """The smaller eye-blink score of each face, None for one too small or not found."""
        import mediapipe
        import numpy
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(data)) as opened:
            image = numpy.asarray(ImageOps.exif_transpose(opened).convert("RGB"))
        height, width = image.shape[:2]
        landmarker = self._load()
        found = []
        for x0, y0, x1, y1 in faces:
            if run.terminate:
                raise providers.Cancelled()
            w, h = (x1 - x0) * width, (y1 - y0) * height
            if w < min_width:
                found.append(None)
                continue
            left, top = max(0, int(x0 * width - BLINK_MARGIN * w)), max(0, int(y0 * height - BLINK_MARGIN * h))
            right = min(width, math.ceil(x1 * width + BLINK_MARGIN * w))
            bottom = min(height, math.ceil(y1 * height + BLINK_MARGIN * h))
            crop = numpy.ascontiguousarray(image[top:bottom, left:right])
            result = landmarker.detect(mediapipe.Image(image_format=mediapipe.ImageFormat.SRGB, data=crop))
            if not result.face_blendshapes:
                found.append(None)
                continue
            scores = {shape.category_name: shape.score for shape in result.face_blendshapes[0]}
            left_eye, right_eye = scores.get("eyeBlinkLeft"), scores.get("eyeBlinkRight")
            found.append(None if left_eye is None or right_eye is None else float(min(left_eye, right_eye)))
        return found

    def release(self):
        if self._landmarker is not None:
            self._landmarker.close()
            self._landmarker = None

    def _load(self):
        if self._landmarker is None:
            from mediapipe.tasks.python.core.base_options import BaseOptions
            from mediapipe.tasks.python.vision import FaceLandmarker, FaceLandmarkerOptions

            self._landmarker = FaceLandmarker.create_from_options(FaceLandmarkerOptions(
                base_options=BaseOptions(model_asset_path=self._path), output_face_blendshapes=True, num_faces=1))
        return self._landmarker


class SignalsProvider:
    """The pixel signals with whichever classifiers and landmarker are installed."""

    def __init__(self, classifiers=(), landmarker=None):
        self.classifiers = list(classifiers)
        self.landmarker = landmarker
        self.memory = sum(c.memory for c in self.classifiers) + (landmarker.memory if landmarker else 0)
        parts = [PIXELS_VERSION, *(c.model for c in self.classifiers)]
        if landmarker is not None:
            parts.append(landmarker.model)
        self.model = "+".join(parts)

    def run_options(self):
        """ONNX Runtime's RunOptions when a classifier runs (its session.run
        takes them, and terminate stops it), a RunHandle otherwise."""
        if not self.classifiers:
            return providers.RunHandle()
        import onnxruntime

        return onnxruntime.RunOptions()

    def signals(self, data, faces, run):
        if not data:
            raise providers.InvalidInput("empty image")
        found = pixel_signals(data, faces)
        nsfw = {}
        for classifier in self.classifiers:
            if run.terminate:
                raise providers.Cancelled()
            nsfw[classifier.name] = classifier.score(data, run)
        found["nsfw"] = nsfw or None
        found["blink"] = self.landmarker.blinks(data, faces, run) if self.landmarker is not None else None
        return found

    def release(self):
        for model in (*self.classifiers, self.landmarker):
            if model is not None:
                model.release()


class FakeSignals:
    """A deterministic stand-in with the standard library alone: values from the image's hash."""

    model = "fake-signals-sha256"
    memory = 0

    def __init__(self):
        self.loaded = False

    def run_options(self):
        return providers.RunHandle()

    def signals(self, data, faces, run):
        if not data:
            raise providers.InvalidInput("empty image")
        self.loaded = True
        digest = hashlib.sha256(data).digest()
        unit = [value / 0xFFFF for value in struct.unpack("<8H", digest[:16])]
        return {
            "sharpness": 1000 * unit[0], "sharpnessTiles": 2000 * unit[1],
            "sharpnessFace": 1000 * unit[2] if faces else None,
            "brightness": 255 * unit[3], "clippedHigh": unit[4] / 10, "clippedLow": unit[5] / 10,
            "phash": digest[16:24].hex(),
            "nsfw": {"fake-nsfw": unit[6]},
            "blink": [round(unit[7], 4) for _ in faces],
        }

    def release(self):
        self.loaded = False
