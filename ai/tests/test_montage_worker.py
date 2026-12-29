"""The montage center's compute Worker (ai/anas_montage), asked as its Go client asks it (internal/montagecompute): a
request a connection, its arrays in memfds, the fields that outgrow a frame in one of them. The expected cards, clips
and briefs follow from the rules written in domain/.

CI installs NumPy and Pillow from the AI runtime lock."""

import importlib.util
import io
import json
import os
import re
import socket
import struct
import tempfile
import unittest
from pathlib import Path

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if not RUNTIME and os.environ.get("ANAS_MONTAGE_PYTHON"):
    raise RuntimeError("montage Worker tests require NumPy and Pillow")

if RUNTIME:
    import numpy as np

    from anas_montage import brief, worker
    from anas_montage.domain import picture


def memfd(array):
    fd = os.memfd_create("test-array")
    os.write(fd, array.tobytes())
    return fd


def send(conn, request, fds=()):
    """Sends a request as a frame, with descriptors it closes."""
    frame = json.dumps(request).encode()
    socket.send_fds(conn, [struct.pack(">I", len(frame)) + frame], fds)
    for fd in fds:
        os.close(fd)


def received(conn):
    """The answer, or None when the connection ends without one."""
    header = conn.recv(4, socket.MSG_WAITALL)
    return json.loads(conn.recv(*struct.unpack(">I", header), socket.MSG_WAITALL)) if header else None


def ask(op, given=None, body=None, **fields):
    """The Worker's answer to op, given its arrays; body holds the fields that go in a memfd."""
    arrays = dict(given or {})
    if body is not None:
        arrays["body"] = np.frombuffer(json.dumps(body).encode(), np.uint8)
    specs = [{"name": name, "dtype": str(a.dtype), "shape": list(a.shape)} for name, a in arrays.items()]
    ours, theirs = socket.socketpair()
    with ours, theirs:
        send(ours, {"op": op, "arrays": specs, **fields}, [memfd(a) for a in arrays.values()])
        worker.handle(theirs)
        return received(ours)


def rounded(value):
    if isinstance(value, dict):
        return {k: rounded(v) for k, v in value.items()}
    if isinstance(value, list):
        return [rounded(v) for v in value]
    return round(value, 3) if isinstance(value, float) else value


def noise(*shape):
    return np.random.default_rng(7).integers(0, 256, shape, dtype=np.uint8)


def shaken(pixels, count=30):
    """The moves of a picture that jumps to and fro: its shake is 0.4 of the jump."""
    return [[pixels * (i % 2), 0.0] for i in range(count)]


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class MeasureTest(unittest.TestCase):
    def test_cards_are_cut_where_the_picture_changes(self):
        pictures = {"A": [1, 0, 0], "a": [0.95, 0.312, 0], "B": [0, 1, 0], "C": [0, 0, 1], "_": [1, 0, 0]}

        def card(n, start, end, windows, times, keys=()):
            return {"id": f"v-{n:03d}", "start": start, "end": end, "windows": windows, "times": times, "keys": list(keys)}

        # A letter is a window of two seconds, _ a black one.
        for name, scenes, expected in (
            ("a glimpse of another picture stays in the card, black is in none", "AAABAAACCCCCCC_",
             [card(1, 0, 14, 7, [1, 7, 11], [0, 3, 5]), card(2, 14, 28, 7, [16.333, 21, 25.667])]),
            ("a card over two minutes is cut where it changes most", "A" * 30 + "a" * 40,
             [card(1, 0, 60, 30, [1, 13, 25, 37, 49], range(0, 30, 6)),
              card(2, 60, 140, 40, [61, 73, 85, 97, 109, 121, 133], range(30, 70, 6))]),
            ("but not within twenty seconds of an end", "A" * 5 + "_" * 60 + "A" * 5,
             [card(1, 0, 140, 10, [1, 131, 133], [0, 65, 66])]),
        ):
            with self.subTest(name):
                answer = ask("cards", {"vectors": np.array([pictures[s] for s in scenes], np.float32),
                                       "flat": np.array([s == "_" for s in scenes], np.uint8)},
                             windows=[{"start": 2 * i, "end": 2 * i + 2} for i in range(len(scenes))], key="v")
                self.assertEqual(rounded(answer), {"ok": True, "cards": expected})

    def test_shake_from_moves_in_chunks_is_the_prototypes_jitter(self):
        # The camera pans by (2, 1) pixels a frame and jumps to and fro by 3.
        base = noise(200, 362)
        frames = np.stack([base[i:i + 180, 2 * i + 3 * (i % 2):][:, :320] for i in range(20)])
        pairs = []
        # Chunks that share their edge frame, as the photo service sends them.
        for start in range(0, 19, 7):
            pairs += ask("quality_part", {"frames": frames[start:start + 8]}, kind="shake")["moves"]
        self.assertEqual(np.round(pairs).tolist(), ([[5, 1], [-1, 1]] * 10)[:19])
        self.assertEqual(worker.shake(pairs), picture.jitter(frames.astype(np.float32)))

    def test_a_keyframe_is_measured_for_what_blocks_it_and_its_light(self):
        from PIL import Image

        patch, dark = noise(288, 512), np.full((288, 512), 20, np.uint8)
        patch[144:] = 180
        for name, pixels, blocked in (("a soft patch from below", patch, 0.44), ("a dark one", dark, 0)):
            with self.subTest(name):
                jpeg = io.BytesIO()
                Image.fromarray(pixels).convert("RGB").save(jpeg, "JPEG", quality=95)
                answer = ask("quality_part", {"jpeg": np.frombuffer(jpeg.getvalue(), np.uint8)}, kind="keyframe")
                self.assertAlmostEqual(answer.pop("light"), pixels.mean(), delta=1)
                self.assertEqual(answer, {"ok": True, "blocked": blocked})
        star = np.zeros((36, 64), np.uint8)
        star[18, 32] = 255
        self.assertEqual(ask("quality_part", {"frame": star}, kind="sharp"), {"ok": True, "points": 434.0})

    def test_a_cards_quality_and_the_reasons_it_cannot_be_used(self):
        good = {"blurs": [2.0, 4.0, 3.0], "blocked": [0.9, 0.24, 0.0], "points": [None, None, 10.0], "moves": shaken(14)}
        whole = {"ok": True, "blur": 3.0, "shake": 5.6, "blocked": 0.24, "points": [None, None, 10.0], "reasons": []}
        for changes, expected in (
            ({}, {}),
            ({"moves": shaken(14.1)}, {"shake": 5.64, "reasons": ["抖动"]}),
            ({"moves": shaken(14, 6)}, {}),
            ({"moves": shaken(99, 5)}, {"shake": 0.0}),
            ({"blurs": [8.1] * 3, "moves": shaken(3)}, {"blur": 8.1, "shake": 1.2, "reasons": ["模糊"]}),
            ({"blurs": [8.0] * 3, "moves": shaken(3)}, {"blur": 8.0, "shake": 1.2}),
            ({"blurs": [9.0] * 3, "moves": None}, {"blur": 9.0, "shake": 0.0}),
            ({"blurs": [3.0, 1.0, None]}, {"blur": None, "reasons": ["黑帧"]}),
            ({"blocked": [0.25, 0.25, 0.0]}, {"blocked": 0.25, "reasons": ["遮挡"]}),
            ({"points": [None, 59.0, 59.0]}, {"points": [None, 59.0, 59.0], "reasons": ["失焦"]}),
            ({"points": [None, 60.0, 60.0]}, {"points": [None, 60.0, 60.0]}),
        ):
            with self.subTest(changes):
                self.assertEqual(ask("quality", **{**good, **changes}), {**whole, **expected})

    def test_the_catalog_leaves_out_poor_and_excluded_cards(self):
        fine = {"blur": 2.0, "shake": 0.0, "blocked": 0.0, "points": [None]}
        shaky = {**fine, "shake": 9.0}
        measures = {"good": fine, "black": {**fine, "blur": None}, "shaky": shaky, "reviewed": shaky}
        cards = [{"id": name, "video": name[0], "start": 0} for name in (*measures, "x1")]
        cards.append({"id": "x2", "video": "x", "start": 2})
        body = {"cards": cards, "measures": measures, "kept": ["reviewed"], "excluded": [{"video": "x", "from": 0, "to": 2}]}
        self.assertEqual(ask("catalog", body=body), {"ok": True, "cards": ["good", "reviewed", "x2"]})
        self.assertEqual(ask("catalog", body={**body, "quality": False})["cards"], ["good", "black", "shaky", "reviewed", "x2"])

    def test_the_clear_span_ends_where_something_covers_the_lens(self):
        def frame(blocks):
            """The keyframe with a soft patch, so many blocks wide, that came up from below."""
            covered = noise(144, 256)
            covered[120:, :16 * blocks + 8 if blocks else 0] = 128
            return covered

        # A frame every half second; 11 blocks are 7.6 % of the picture, 12 are 8.3 %.
        before, after = (np.stack([frame(n) for n in blocks]) for blocks in ((12, 12, 11, 0, 0), (0, 0, 11, 12, 0)))
        arrays = {"key": frame(0), "before": before, "after": after}
        self.assertEqual(ask("clear", arrays, key=10.0, lo=8.0, hi=12.0), {"ok": True, "span": [8.75, 11.25]})
        self.assertEqual(ask("clear", {**arrays, "after": after[:3]}, key=10.0, lo=10.0, hi=11.0)["span"], [10.0, 11.0])

    def test_likeness_is_the_cosine_of_the_mean_windows(self):
        def rows(*values):
            return np.array(values, np.float32)

        answer = ask("likeness", {"a": rows([1, 0], [3, 0]), "b": rows([1, 1], [1, -1], [1, 3])})
        self.assertEqual(rounded(answer), {"ok": True, "likeness": 0.707})
        for b in (rows([1, 0, 0]), np.zeros((0, 2), np.float32), rows([0, 0]), rows(1, 0)):
            with self.subTest(b=b.shape):
                self.assertEqual(ask("likeness", {"a": rows([1, 0]), "b": b})["error"]["code"], "invalid_input")


def case(cards, *parts):
    """A fill of cards {id: (video, start, end, key frames)} for parts of one picture each: (level, beats, slots)."""
    beats = [{"shot_size": "远景", "what": "海"}, {"shot_size": "全景", "what": "船"}]
    described = {cid: {"id": cid, "video": video, "start": start, "end": end, "times": times, "frames": ["f1", "f2"],
                       "answer": {"beats": beats[:len(times)]}}
                 for cid, (video, start, end, times) in cards.items()}
    pictures = [[{"beats": ids, "shows": "海", "link": "切入"}] for _, ids, _ in parts]
    scenes = [[{"cards": [ids[0].split("/")[0]], "query": "海边"}] for _, ids, _ in parts]
    return {
        "fps": 30, "rows": [{k: c[k] for k in ("video", "start", "end")} for c in described.values()],
        "cards": described, "catalog": list(cards), "music": {"parts": [{"level": level} for level, _, _ in parts]},
        "planned": {"answer": {"parts": [{"name": "开场", "pictures": p} for p in pictures]},
                    "slots": [[slots] for _, _, slots in parts]},
        "picked": {"parts": [{"scenes": s} for s in scenes]},
    }


def tiny_case(slots=((0.0, 2.0), (2.0, 4.0))):
    """One picture of two 2-second slots, from a card of two beats."""
    return case({"c1": ("v", 0.0, 20.0, [3.0, 12.0])}, ("主歌", ["c1/1", "c1/2"], slots))


def pin(beat, *slot):
    return {"part": 1, "picture": 1, "slot": list(slot), "beat": beat}


def shots(answer):
    """What each clip shows and where, without the fields the plan gave it."""
    return [(c["beat"], c["slot"], c["start"], c["end"]) for c in answer["clips"]]


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class FillTest(unittest.TestCase):
    def fill(self, request, *pictures):
        """The fill to its end, every span it asks for taken as clear, and what it asked for."""
        known, asked, vectors = {}, [], np.array(pictures or [[1, 1]] * len(request["rows"]), np.float32)
        while "need" in (answer := ask("fill", {"vectors": vectors}, {**request, "known": known})):
            need = answer["need"]
            self.assertNotIn(need["name"], known)
            asked.append(need)
            known[need["name"]] = [need["lo"], need["hi"]]
        self.assertTrue(answer["ok"], answer)
        return rounded(answer), asked

    def test_the_fill_asks_for_a_span_at_a_time_then_gives_the_timeline(self):
        answer, asked = self.fill(tiny_case())
        # The closing picture is filled from its last slot; a shot has its key frame a third in.
        self.assertEqual(asked, [
            {"name": "c1/1@1.00-5.00", "beat": "c1/1", "video": "v", "key": 3.0, "lo": 1.0, "hi": 5.0, "turned": False},
            {"name": "c1/2@10.00-14.00", "beat": "c1/2", "video": "v", "key": 12.0, "lo": 10.0, "hi": 14.0, "turned": False}])
        same = {"card": "c1", "video": "v", "part": 1, "partName": "开场", "picture": 1, "level": "主歌", "query": "海边",
                "shows": "海", "link": "切入", "share": 2.0, "weight": "画面1"}
        self.assertEqual(answer, {"ok": True, "short": [], "clips": [
            {**same, "beats": [1], "beat": "c1/1", "start": 2.333, "end": 4.333, "key": 3.0, "slot": [0.0, 2.0], "frame": "f1",
             "shotSize": "远景", "what": "海"},
            {**same, "beats": [2], "beat": "c1/2", "start": 11.333, "end": 13.333, "key": 12.0, "slot": [2.0, 4.0], "frame": "f2",
             "shotSize": "全景", "what": "船"}]})

    def test_a_slots_frames_move_with_its_shot_into_shooting_order(self):
        # At 30 frames a second the first slot has 61 frames; the last, which the first beat fills, has 62.
        answer, _ = self.fill(tiny_case([[0.0, 2.05], [2.05, 4.10]]))
        self.assertEqual([(c["beat"], c["slot"], c["share"]) for c in answer["clips"]],
                         [("c1/1", [0.0, 2.067], 2.067), ("c1/2", [2.067, 4.1], 2.033)])

    def test_a_short_card_is_helped_by_the_one_most_like_it_and_the_last_shot_slowed(self):
        cards = {"a": ("v", 0.0, 3.0, [1.0]), "other": ("w", 0.0, 9.0, [4.0]), "like": ("v", 10.0, 30.0, [12.0, 20.0]),
                 "end": ("x", 0.0, 3.0, [1.0])}
        parts = ("安静", ["a/1"], [[0.0, 4.0], [4.0, 6.0]]), ("高潮", ["end/1"], [[6.0, 8.0], [8.0, 10.0]])
        answer, _ = self.fill(case(cards, *parts), [1, 0], [0, 1], [0.9, 0.1], [0, 1])
        # The first shot gives half a second away, so that none is shorter than 1.5 s; the climax is one shot across
        # the bar line.
        self.assertEqual(shots(answer), [("a/1", [0.0, 4.0], 0.0, 2.5), ("like/1", [0.0, 4.0], 11.5, 13.0),
                                         ("like/2", [4.0, 6.0], 19.333, 21.333), ("end/1", [6.0, 10.0], 0.0, 3.0)])
        self.assertEqual([(c["share"], c.get("slow", 1)) for c in answer["clips"]], [(2.5, 1), (1.5, 1), (2.0, 1), (4.0, 1.333)])
        self.assertEqual(answer["short"], [])

    def test_pins_lead_each_slot_where_the_film_had_it(self):
        plain, _ = self.fill(tiny_case())
        self.assertEqual(self.fill({**tiny_case(), "pins": [pin("c1/1", 0, 2), pin("c1/2", 2, 4)]})[0], plain)
        for name, times, end, pins, expected, short in (
            ("swapped", [3.0, 12.0], 20.0, [pin("c1/2", 0.0, 2.0), pin("c1/1", 2.0, 4.0)],
             [("c1/2", [0.0, 2.0], 11.333, 13.333), ("c1/1", [2.0, 4.0], 2.333, 4.333)], []),
            ("a deleted neighbour's slot joined to it", [3.0, 12.0], 20.0, [pin("c1/2", 0.0, 4.0)],
             [("c1/2", [0.0, 4.0], 10.667, 14.667)], []),
            # Two beats of one card a second apart: the first slot's shot, cut around its own key frame, would run
            # over the second's, and the second pin would be passed over as footage already used.
            ("a key frame kept for a later slot", [3.0, 4.0], 20.0, [pin("c1/1", 0.0, 2.0), pin("c1/2", 2.0, 4.0)],
             [("c1/1", [0.0, 2.0], 2.0, 4.0), ("c1/2", [2.0, 4.0], 4.0, 6.0)], []),
            # Dragged the other way round, with the card ending soon after: what the first slot lacks is reported.
            ("nor taken from an earlier one", [3.5, 4.0], 5.2, [pin("c1/2", 0.0, 2.0), pin("c1/1", 2.0, 4.0)],
             [("c1/2", [0.0, 2.0], 3.52, 5.187), ("c1/1", [2.0, 4.0], 1.52, 3.52)], [[1, 1, 0.0, 2.0, 10]]),
        ):
            with self.subTest(name):
                request = {**tiny_case(), "pins": pins}
                request["cards"]["c1"] |= {"times": times, "end": end}
                answer, _ = self.fill(request)
                self.assertEqual((shots(answer), answer["short"]), (expected, short))

    def test_pins_the_film_cannot_have_are_refused(self):
        good = pin("c1/1", 0.0, 4.0)
        for pins in (
            [], {}, "c1/1", ["c1/1"], [None], [pin("c1/1", 0.0, 2.0), pin("c1/2", 2.5, 4.0)],
            *([{**good, **wrong}] for wrong in (
                {"part": 2}, {"part": 0}, {"picture": 2}, {"slot": None}, {"slot": [0.0]}, {"slot": [0.0, 4.0, 8.0]},
                {"slot": "04"}, {"slot": [4.0, 4.0]}, {"slot": [0.0, float("inf")]}, {"beat": "c1/3"}, {"beat": "c1/0"}, {"beat": "c2/1"},
                {"beat": "c1/"}, {"beat": "c1/²"}, {"beat": 1},
                # As JSON has them: int() and float() would take these for part 1 and a time.
                {"part": "1"}, {"part": 1.9}, {"part": True}, {"picture": "1"}, {"picture": 1.0}, {"slot": ["0", 4.0]},
                {"slot": [False, 4.0]})),
        ):
            with self.subTest(pins=pins), self.assertRaises(worker.Refused):
                worker.pins({**tiny_case(), "pins": pins})


def described(cid, video, start, end):
    """A card as the photo library describes it: the reader's beats name their key frames, not their spans."""
    return {"id": cid, "video": video, "start": start, "end": end, "times": [start + 1, start + 4], "frames": ["f1", "f2"],
            "answer": {"scene": "海边", "camera": "船上", "summary": "沿海边走", "process": ["走到海边", "望向远处"],
                       "beats": [{"frames": [1, 1], "shot_size": "全景", "what": "海"},
                                 {"frames": [2, 2], "shot_size": "近景", "what": "人"}]}}


CARDS = [described("v1-0", "photo:a", 0.0, 10.0), described("v2-0", "photo:b", 60.0, 72.0)]
MUSIC = {"song": "/songs/abc/audio.mp3", "seconds": 8.0,
         "parts": [{"start": 0.0, "end": 4.0, "level": "主歌", "slots": [[0.0, 4.0]]},
                   {"start": 4.0, "end": 8.0, "level": "副歌", "slots": [[4.0, 5.0], [5.0, 6.0], [6.0, 8.0]]}]}
PICKED = {"design": "从海边开始", "opening": "v1-0", "ending": "v2-0", "unmet": [],
          "parts": [{"name": "海", "summary": "海边", "link": "开场", "scenes": [{"query": "海边远景", "cards": ["v1-0"]}]},
                    {"name": "人", "summary": "人", "link": "走近", "scenes": [{"query": "人望海", "cards": ["v2-0", "gone"]}]}]}
TEXT, TEXTS = {"type": "string"}, {"type": "array", "items": {"type": "string"}}


def schema(**fields):
    return {"type": "object", "required": list(fields), "properties": fields}


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class BriefTest(unittest.TestCase):
    maxDiff = None

    def plan(self, step, **more):
        request = {"step": step, "cards": CARDS, "music": MUSIC, "ask": "多一点海", "chronological": False}
        return ask("plan_brief", body={**request, **more})

    def test_the_outlines_brief(self):
        def part(most):
            """A part takes no more pictures than its own music part has slots: a picture past them is never filled."""
            ids = {"type": "array", "minItems": 1, "maxItems": 3, "items": {"type": "string", "enum": ["v1-0", "v2-0"]}}
            return schema(name=TEXT, summary=TEXT, link=TEXT, scenes={
                "type": "array", "minItems": 1, "maxItems": most, "items": schema(query=TEXT, cards=ids)})

        answer = self.plan("pick")
        self.assertEqual(answer.pop("schema"), schema(
            design=TEXT, opening=TEXT, ending=TEXT, unmet=TEXTS,
            parts={"type": "array", "minItems": 2, "maxItems": 2, "prefixItems": [part(1), part(3)], "items": False}))
        self.assertEqual(answer, {"ok": True, "template": "plan-v2", "data": {
            "instruction": "，把这些素材剪成一个有开头、中间和结尾的短片；多一点海", "minutes": 0.4, "cardCount": 2,
            "lineFormat": "每行：卡片 id 所在视频 起始时间 时长 | 场景 | 过程（这张卡片里依次发生的事）",
            "catalog": ["v1-0 视频1 0:00 10秒 | 海边（船上） | 走到海边 → 望向远处",
                        "v2-0 视频2 1:00 12秒 | 海边（船上） | 走到海边 → 望向远处"],
            "music": {"song": "audio", "seconds": 8, "parts": [
                {"part": 1, "from": 0, "to": 4, "level": "主歌", "shots": 1, "shotSeconds": 4.0},
                {"part": 2, "from": 4, "to": 8, "level": "副歌", "shots": 3, "shotSeconds": 1.0}]},
            "order": "free", "partCount": 2, "targetSeconds": 8}})

    def test_the_shots_brief_and_the_answer_turned_back(self):
        def shown(query, count, card, video, start, end):
            """A picture's data; each beat runs from its key frame to the next, the first from the card's start, 6 s at most."""
            beats = [{"beat": f"{card}/1", "shotSize": "全景", "seconds": 4, "what": "海"},
                     {"beat": f"{card}/2", "shotSize": "近景", "seconds": 6, "what": "人"}]
            return [{"picture": 1, "query": query, "seconds": 4, "shots": count, "cards": [
                {"card": card, "video": video, "from": start, "to": end, "scene": "海边（船上）", "summary": "沿海边走", "beats": beats}]}]

        def part(*ids):
            beats = {"type": "array", "minItems": 2, "maxItems": 2, "items": {"type": "string", "enum": list(ids)}}
            return schema(画面1=schema(beats=beats, shows=TEXT, link=TEXT))

        answer = self.plan("shots", picked=PICKED, chronological=True)
        self.assertEqual(answer.pop("schema"), schema(
            parts=schema(段落1=part("v1-0/1", "v1-0/2"), 段落2=part("v2-0/1", "v2-0/2")), unmet=TEXTS))
        self.assertEqual(answer, {
            "ok": True, "template": "plan-v2", "pictures": [1, 1],
            "slots": [[[[0.0, 4.0]]], [[[4.0, 5.0], [5.0, 6.0], [6.0, 8.0]]]],
            "data": {"instruction": "按拍摄时间顺序，把这些素材剪成一个有开头、中间和结尾的短片；多一点海", "targetSeconds": 8,
                     "design": "从海边开始", "parts": [
                         {"part": 1, "name": "海", "summary": "海边", "link": "开场",
                          "pictures": shown("海边远景", 1, "v1-0", 1, "0:00", "0:10")},
                         {"part": 2, "name": "人", "summary": "人", "link": "走近",
                          "pictures": shown("人望海", 3, "v2-0", 2, "1:00", "1:12")}]}})
        first, second = {"beats": ["v1-0/1"], "shows": "海", "link": "开场"}, {"beats": ["v2-0/1"], "shows": "人", "link": "走近"}
        answer = {"unmet": ["雪"], "parts": {"段落1": {"画面1": first}, "段落2": {"画面1": second}}}
        turned = ask("shots_answer", body={"answer": answer, "pictures": [1, 1], "picked": PICKED})
        self.assertEqual(turned["answer"], {"unmet": ["雪"], "parts": [
            {"name": "海", "summary": "海边", "pictures": [first]}, {"name": "人", "summary": "人", "pictures": [second]}]})

    def test_a_recuts_briefs_carry_its_sentence_and_the_plan_it_starts_from(self):
        kept = {"beats": ["v1-0/2", "v1-0/1"], "shows": "海", "link": "开场"}
        base = {"outline": PICKED, "shots": [{"name": "海", "pictures": [{**kept, "seconds": 4}]}]}
        for step, more in (("pick", {}), ("shots", {"picked": PICKED})):
            with self.subTest(step):
                plain = self.plan(step, **more, change="", base=None)
                recut = self.plan(step, **more, change="结尾留长一点", base=base)
                self.assertEqual(plain["template"], brief.TEMPLATE)
                data = {**plain["data"], "change": "结尾留长一点", "base": {"outline": PICKED, "shots": [[kept]]}}
                self.assertEqual(recut, {**plain, "template": "plan-v3", "data": data})

    def test_the_recut_template_starts_from_base_and_changes_only_what_change_asks(self):
        plan, recut = ((Path(brief.__file__).parent / "prompts" / f"{name}.md").read_text(encoding="utf-8")
                       for name in (brief.TEMPLATE, brief.RECUT_TEMPLATE))
        self.assertIn("从 base 出发，只改 change 要求的地方", recut)
        self.assertIn("只出一版", recut)
        self.assertNotIn("还有下一版", recut)
        # The fields the planner fills, and the same two steps' rules as plan-v2.
        for template in (plan, recut):
            self.assertEqual(set(re.findall(r"\$\w+", template)), {"$job_id", "$round_id", "$token", "$target"})
        self.assertEqual(recut[recut.index("## 第一步：大纲"):], plan[plan.index("## 第一步：大纲"):])


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class ProtocolTest(unittest.TestCase):
    def test_a_request_that_cannot_be_answered_is_invalid_input(self):
        two = np.zeros((2, 2), np.uint8)
        # The Go client reads this message: a Worker from before the operation is one to wait for.
        self.assertEqual(ask("new"), {"ok": False, "error": {"code": "invalid_input", "message": "unknown operation 'new'"}})
        spec = {"name": "frame", "dtype": "uint8", "shape": [2, 2]}
        one = np.zeros((1, 2), np.float32)
        for name, op, arrays, fields in (
            ("an array of another length", "quality_part", {"frame": two},
             {"kind": "sharp", "arrays": [{**spec, "shape": [4, 2]}]}),
            ("an array of another type", "quality_part", {"frame": two.astype(np.float64)}, {"kind": "sharp"}),
            ("an array without its shape", "quality_part", {"frame": two},
             {"kind": "sharp", "arrays": [{**spec, "shape": None}]}),
            ("a descriptor without its array", "quality_part", {"frame": two}, {"kind": "sharp", "arrays": []}),
            ("a body that is no object", "catalog", {}, {"body": []}),
            ("a field missing", "catalog", {}, {"body": {}}),
            ("an unknown part", "quality_part", {}, {"kind": "colour"}),
            ("a sharp frame of three dimensions", "quality_part", {"frame": two[None]}, {"kind": "sharp"}),
            ("shake frames of another size", "quality_part", {"frames": two[None]}, {"kind": "shake"}),
            ("windows without vectors", "cards", {"vectors": one, "flat": two[0]}, {"windows": [{"start": 0, "end": 2}] * 2}),
            ("keyframes that differ in number", "quality", {},
             {"blurs": [1.0], "blocked": [0, 0], "points": [None], "moves": []}),
            ("vectors without rows", "fill", {"vectors": two.astype(np.float32)}, {"body": tiny_case()}),
            ("a step there is not", "plan_brief", {}, {"body": {"step": "cut", "cards": []}}),
            ("a structure that is not allin1's", "music", {"loudness": one[0]}, {"structure": {}}),
        ):
            with self.subTest(name):
                self.assertEqual(ask(op, arrays, **fields)["error"]["code"], "invalid_input")

    def test_a_failure_of_the_workers_own_is_internal_and_the_next_request_is_served(self):
        path = os.path.join(self.enterContext(tempfile.TemporaryDirectory()), "compute.sock")
        Path(path).touch()  # what a Worker that was killed leaves
        broken = {"op": "quality_part", "kind": "keyframe", "arrays": [{"name": "jpeg", "dtype": "uint8", "shape": [10]}]}
        still = {"op": "quality", "blurs": [1.0], "blocked": [0], "points": [None], "moves": []}
        callers = []
        with worker.listening_socket(path) as listener:
            for request, fds in ((broken, [memfd(np.zeros(10, np.uint8))]), ("no request", []), (still, [])):
                callers.append(self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)))
                callers[-1].connect(path)
                send(callers[-1], request, fds)
            listener.setblocking(False)
            with self.assertLogs(worker.log), self.assertRaises(BlockingIOError):  # when no caller is left
                worker.serve(listener)
        self.assertEqual([received(conn) for conn in callers], [
            {"ok": False, "error": {"code": "internal", "message": "the operation failed"}}, None,
            {"ok": True, "blur": 1.0, "shake": 0.0, "blocked": 0.0, "points": [None], "reasons": []}])


if __name__ == "__main__":
    unittest.main()
