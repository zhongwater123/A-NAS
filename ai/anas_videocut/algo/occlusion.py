"""镜头被意外挡住的卡片分四档（docs/specs/videocut-occlusion.md）。

卡片描述（montage-card/v3）的 occlusion 只列被挡住的关键帧，seen 是模型看过的关键帧，都按卡片的关键帧从 1 数。
相册存的是模型的原始回答，过滤与分档在这里算：改过滤词或分档规则只升 RULES，不用重写描述。
"""

# 遮挡物写了这些的，是场景里本来就有的东西，这张关键帧按“无”算。按包含匹配：“手指和车窗”也算“无”。
# 不收“水”“雾”：镜头上的水滴、镜头起雾都是真遮挡。来历见 docs/research/videocut-occlusion.md。
WORDS = ("窗", "机翼", "螺旋桨", "栏杆", "船", "车体", "车身", "旋翼", "反光", "玻璃", "影子", "阴影", "气泡", "云")
RULES = "card-occlusion/v1"
NONE, EDGE, MOST = "无", "边缘", "大部分"
HEAVY = {NONE: 0, EDGE: 1, MOST: 2}
SCRAP, SCRAP_PART, DEGRADED, NORMAL = "废片", "废片段", "降级", "正常"


def levels(description: dict) -> dict[int, str] | None:
    """模型看过的每张关键帧的遮挡程度 {编号: 无/边缘/大部分}；没有 occlusion 或 seen 的描述（v3 以前）是 None。

    遮挡物含过滤词的按“无”；同一张写了两次取较重的一项；不在 seen 里的编号不算。
    """
    seen, occlusion = description.get("seen"), description.get("occlusion")
    if not isinstance(seen, list) or not isinstance(occlusion, list):
        return None
    out = dict.fromkeys(seen, NONE)
    for item in occlusion:
        frame, level = item["image"], item["occluded"]
        if frame not in out or level not in HEAVY:
            continue
        if any(word in item.get("by", "") for word in WORDS):
            level = NONE
        if HEAVY[level] > HEAVY[out[frame]]:
            out[frame] = level
    return out


def tier(description: dict) -> dict | None:
    """卡片的档：{"tier", "blocked"（挡住大半的关键帧）, "edge"（只挡一角的）, "rules"}；v3 以前的描述是 None。

    大部分的关键帧超过看过的一半是废片，有但不过半是废片段，只有边缘是降级，都没有是正常。
    """
    found = levels(description)
    if found is None:
        return None
    blocked = sorted(k for k, level in found.items() if level == MOST)
    edge = sorted(k for k, level in found.items() if level == EDGE)
    if blocked and len(blocked) * 2 > len(found):
        name = SCRAP
    elif blocked:
        name = SCRAP_PART
    elif edge:
        name = DEGRADED
    else:
        name = NORMAL
    return {"tier": name, "blocked": blocked, "edge": edge, "rules": RULES}
