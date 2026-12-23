"""Shared shapes for the album-memories offline experiment (development only).

The experiment follows the selection cards as decided (docs/research/photo-memories-offline-experiment.md;
the product decisions in docs/decisions/2026-11-12-photo-memories-offline-decisions.md): stories are computed from what the Catalog already holds (capture time,
vectors, people, signals), so these records carry only that. Every module of
the experiment (memories_data, _signals, _recall, _select, _titles, _report)
passes photos around as Photo and writes results through Report-like JSON.

A missing signal is None, never 0 (D2): "not computed" ranks as neutral.
"""

import dataclasses
import math
from datetime import datetime

import numpy as np


@dataclasses.dataclass
class Face:
    """One face or pet found in a photo, as the Catalog's occurrences hold it."""

    box: tuple[float, float, float, float]  # x, y, width, height in pixels of the analysed image
    person: str | None = None  # the person it belongs to, None when not placed
    named: bool = False
    hidden: bool = False
    kind: str = "face"  # face, cat or dog
    # S4: the smaller of the two eye-blink scores, 0-1, so it is high only when both
    # eyes are closed (S4: a face counts as closed when both scores reach the
    # threshold); None when not computed.
    blink: float | None = None


@dataclasses.dataclass
class Photo:
    """One photo asset of a library, with what the experiment knows about it."""

    key: str  # stable id, e.g. "camroll:10191539_N03/1252543083"
    library: str
    taken_at: datetime | None  # local capture time; None means no capture time (D2: not recalled by time)
    width: int = 0
    height: int = 0
    vector: np.ndarray | None = None  # L2-normalised image vector
    faces: list[Face] = dataclasses.field(default_factory=list)
    signals: dict[str, float | None] = dataclasses.field(default_factory=dict)  # S1-S7 values by name
    excluded: str | None = None  # why the filters took it out (S3, S7, hidden person, ...), None when it stays
    labels: frozenset[str] = frozenset()  # calibrated AI labels it belongs to (R4)
    lat: float | None = None
    lon: float | None = None
    phash: int | None = None  # 63-bit perceptual hash (memories_layout), V1's composition check
    media_type: str | None = None  # where the key does not end in the file's name (camroll); None: the name says it


def auc(yes, no):
    """Area under the ROC curve: the chance that a score from yes is above one from no,
    a tie counting half; None when either side is empty. Written out here, like
    wilson_lower, because make ai-test and CI install NumPy but not scikit-learn;
    where scikit-learn is there, a test checks it against roc_auc_score."""
    if not yes or not no:
        return None
    return sum((a > b) + 0.5 * (a == b) for a in yes for b in no) / (len(yes) * len(no))


def wilson_lower(right, judged, z=1.6448536269514722):
    """The one-sided 95% Wilson lower bound of right / judged, as the repository's
    calibration uses (eval/calibrate.py `credible`, through SciPy). Written out
    here so the experiment needs only NumPy; tests check it against known values."""
    if judged <= 0:
        return 0.0
    p = right / judged
    z2 = z * z
    centre = p + z2 / (2 * judged)
    margin = z * math.sqrt(p * (1 - p) / judged + z2 / (4 * judged * judged))
    return (centre - margin) / (1 + z2 / judged)
