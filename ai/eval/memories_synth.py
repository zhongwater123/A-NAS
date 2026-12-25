"""Synthetic photo libraries for measuring the daily memories pass (development only).

E2 gate 3 is measured on the lab NAS, and ai/AGENTS.md keeps datasets and
caches off the NAS. So the NAS run uses libraries made here from a seed: no
photo, no vector of a real photo and no place of anyone goes to the device.
They are shaped like a phone library, which is what the cost depends on:

- `years` of photos, taken in sessions (an outing, a dinner) on random days,
  most small and a few large, with more photos at weekends;
- each session has a topic vector its photos lie close to, so R1 events and
  V1's near-copy checks see what they see in a real library; one photo in
  seven starts a burst of 2-6 near copies a second or two apart, which is an
  S2 stack, with nearly the same pHash;
- photos are taken near home, except on two or three trips a year of 3-10 days
  500-2,000 km away, which are given as memories_trips output (trip detection
  runs when photos are indexed, not in the daily pass);
- a third of the photos have one to four faces, some of a named person, with
  blink scores; the signals the K1 card uses have plausible ranges.

Vectors are 768 floats, as EmbeddingGemma's, stored as float32 as the Catalog
keeps them. Nothing here is fitted to a real library: the numbers are round
guesses, chosen so the measurement does not flatter the pass (large sessions,
many bursts).
"""

import math
from datetime import datetime, timedelta

import numpy as np

from eval.memories_types import Face, Photo

DIM = 768
HOME = (31.0, 121.0)  # a made-up home; only distances matter


def _unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def _offset(lat, lon, km, bearing):
    """(lat, lon) `km` away from (lat, lon) along `bearing` radians (flat-earth, fine for a test)."""
    dlat = km / 111.0 * math.cos(bearing)
    dlon = km / (111.0 * max(0.2, math.cos(math.radians(lat)))) * math.sin(bearing)
    return lat + dlat, ((lon + dlon + 180) % 360) - 180


def head(seed=0):
    """A stand-in importance head of the exported head's shape (w: 768 floats, b)."""
    rng = np.random.default_rng(seed)
    return rng.normal(scale=0.05, size=DIM), 0.5


def library(n, seed=0, years=10, first_year=2016, name="synthetic"):
    """(photos, stacks, trips) of one library of about `n` photos (exactly n)."""
    rng = np.random.default_rng(seed)
    start = datetime(first_year, 1, 1)
    days = years * 365
    trips, trip_days = [], {}
    for year in range(years):
        for _ in range(int(rng.integers(2, 4))):
            first = year * 365 + int(rng.integers(0, 355))
            length = int(rng.integers(3, 11))
            lat, lon = _offset(*HOME, float(rng.uniform(500, 2000)), float(rng.uniform(0, 2 * math.pi)))
            trip = {"key": f"trip:{name}:{len(trips)}", "photos": [], "days": length, "destinations": [],
                    "countries": [], "first": first, "last": first + length - 1}
            for d in range(first, first + length):
                trip_days.setdefault(d, (trip, lat, lon))
            trips.append(trip)

    photos, stacks = [], []
    while len(photos) < n:
        day = int(rng.integers(0, days))
        when = start + timedelta(days=day)
        on_trip = trip_days.get(day)
        if not on_trip and when.weekday() < 5 and rng.random() < 0.5:
            continue  # fewer sessions on weekdays
        size = int(rng.geometric(1 / 40)) if rng.random() < 0.08 else int(rng.geometric(1 / 6))
        if on_trip:
            size *= 2
        topic = _unit(rng.normal(size=DIM))
        t = when + timedelta(hours=float(rng.uniform(8, 20)))
        lat, lon = (on_trip[1], on_trip[2]) if on_trip else _offset(*HOME, float(rng.exponential(5)),
                                                                       float(rng.uniform(0, 2 * math.pi)))
        for _ in range(size):
            if len(photos) >= n:
                break
            base = _unit(0.8 * topic + 0.6 * _unit(rng.normal(size=DIM)))
            phash = int(rng.integers(0, 2**63))
            copies = int(rng.integers(3, 8)) if rng.random() < 1 / 7 else 1
            members = []
            for c in range(min(copies, n - len(photos))):
                vector = base if c == 0 else _unit(base + 0.25 * _unit(rng.normal(size=DIM)))  # cosine about 0.97
                p = Photo(key=f"{name}/{len(photos):07d}", library=name, taken_at=t, width=4032, height=3024,
                          vector=vector.astype(np.float32))
                p.lat, p.lon = float(lat + rng.normal(scale=0.001)), float(lon + rng.normal(scale=0.001))
                p.phash = phash ^ (1 << int(rng.integers(0, 63))) if c else phash
                p.signals = {
                    "sharpness": float(rng.lognormal(5, 0.8)),
                    "sharpness_tiles": float(rng.lognormal(5, 0.8)),
                    "sharpness_face": float(rng.lognormal(5, 0.8)),
                    "brightness": float(rng.uniform(40, 220)),
                    "clipped_high": float(rng.beta(1, 30)),
                    "clipped_low": float(rng.beta(1, 30)),
                    "document": float(rng.beta(1, 12)),
                    "aesthetic": float(rng.normal(5, 1)),
                }
                if rng.random() < 1 / 3:
                    for _ in range(int(rng.integers(1, 5))):
                        w = float(rng.uniform(60, 600))
                        person = f"person{int(rng.integers(0, 12))}" if rng.random() < 0.7 else None
                        p.faces.append(Face(box=(float(rng.uniform(0, 1600 - w)), float(rng.uniform(0, 1200 - w)), w, w),
                                            person=person, named=person is not None and person < "person6",
                                            blink=float(rng.beta(1, 8))))
                photos.append(p)
                members.append(p.key)
                if on_trip:
                    on_trip[0]["photos"].append(p.key)
                t += timedelta(seconds=float(rng.uniform(0.5, 2.0)))
            if len(members) > 1:
                stacks.append(members)
            t += timedelta(seconds=float(rng.exponential(180)))
    for trip in trips:
        trip["start"] = (start + timedelta(days=trip.pop("first"))).isoformat(sep=" ")
        trip["end"] = (start + timedelta(days=trip.pop("last"), hours=23)).isoformat(sep=" ")
    photos.sort(key=lambda p: p.taken_at)
    return photos, stacks, [t for t in trips if t["photos"]]
