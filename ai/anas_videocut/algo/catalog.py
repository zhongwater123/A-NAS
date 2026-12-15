"""规划能用的卡片目录：去掉误拍、画质差的、（只用横拍时）竖拍的卡片。"""

from .quality import poor


def left_out(excluded: list[dict]) -> dict:
    """用户标的误拍（手指挡镜头、黑场）：{视频: [(起, 止)]}。excluded 是 excluded.json 里这组素材的条目。"""
    out = {}
    for x in excluded:
        out.setdefault(x["video"], []).append((float(x["from"]), float(x["to"])))
    return out


def usable(described: list[dict], measures: dict, kept: set, excluded: list[dict], *, quality: bool = True,
           wide: bool = False, upright=None, videos=None) -> list[dict]:
    """能进目录的卡片，按原顺序。measures：quality-<case>.json；kept：人工复核保留的卡片；upright(card)：竖拍；
    videos：只要这些视频的卡片（None 是全部）。"""
    bad = poor(measures, kept) if quality else {}
    out_spans = left_out(excluded)
    return [c for c in described if c["id"] not in bad
            and not any(a - 0.01 <= c["start"] < b - 0.01 for a, b in out_spans.get(c["video"], []))
            and not (wide and upright(c)) and (videos is None or c["video"] in videos)]


def best_videos(labels: dict, cards: dict) -> set:
    """有节拍被标为精彩的视频。"""
    return {cards[b.rsplit("/", 1)[0]]["video"] for b, mark in labels.items()
            if mark == "3" and b.rsplit("/", 1)[0] in cards}
