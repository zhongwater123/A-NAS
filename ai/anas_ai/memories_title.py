"""The memories' titles in the Worker (docs/architecture/photo-memories.md#标题).

Two operations, as the offline experiment's stage 5 runs them
(ai/eval/memories_generate.py): describe_photos writes G2's one-sentence
caption of each key photo's grid thumbnail, and write_title writes the title
from a card of facts and those captions, with G4's checks and repairs, one
retry with the problems, and G1's template when that fails too
(anas_ai.titles.write_story). The prompts and rules are the experiment's;
their versions are PHOTO_TEMPLATE and TITLE_TEMPLATE.

The photo service sends facts, never a prompt. It checks the title again
for what concerns privacy (a hidden person's name, numbers) before storing it.
"""

from datetime import date, datetime

from anas_ai import titles

PHOTO_TEMPLATE = "memories-photo/v1"
TITLE_TEMPLATE = "memories-title/v1"
# The key photos of a story: the experiment describes 3 (memories_generate.KEY_PHOTOS).
FEWEST_PHOTOS, MOST_PHOTOS = 1, 5
# The plan's token budget (memories_generate.PLAN_TOKENS).
PLAN_TOKENS = 700
# Bounds on what a request lists: a library's named people and its place names.
MOST_NAMES, MOST_PLACES = 2000, 20000
KINDS = ("on_this_day", "event", "trip", "person_recent", "person_together", "person_years", "theme")
LEVELS = ("place", "admin2", "region", "admin1")


class InvalidFacts(ValueError):
    """The request's facts do not describe a story."""


def caption(reader, data, run):
    """G2 for one photo: its caption, or None when the model wrote nothing.

    As memories_generate.Captions.get: a caption that guesses what someone
    thinks or does a thing for is asked again, once, for what is visible.
    """
    text = reader.caption(data, titles.CAPTION_PROMPT, run)
    if text and titles.guessed_words(text):
        second = titles.visible_caption(reader.caption(data, titles.CAPTION_PROMPT_VISIBLE, run))
        if second:
            text = second
    return text or None


def write_title(reader, request, run):
    """G3 and G4 for one story: {"title", "subtitle", "source", "rejected"}.

    source is "model", or "template" when G4 rejected both answers; rejected
    holds each rejected answer's problems. InvalidFacts for a request whose
    facts or photos do not fit.
    """
    facts, photos, names, places = checked(request)

    def ask(prompt, schema):
        return reader.plan(prompt, schema, PLAN_TOKENS, run)

    written = titles.write_story(facts, photos, ask, library_names=names, place_names=places)
    return {"title": written["title"], "subtitle": written["subtitle"], "source": written["source"],
            "rejected": written["rejected"]}


def checked(request):
    """The request's facts, key photos, names and places; InvalidFacts when one does not fit."""
    return (story_facts(request.get("facts")), key_photos(request.get("photos")),
            strings(request.get("names", []), MOST_NAMES), strings(request.get("places", []), MOST_PLACES))


def strings(value, most):
    if not isinstance(value, list) or len(value) > most or not all(isinstance(v, str) for v in value):
        raise InvalidFacts(f"a list of at most {most} strings")
    return value


def counts(value):
    """[[name, count]] as [(name, count)]."""
    if not isinstance(value, list):
        raise InvalidFacts("counts must be a list")
    out = []
    for item in value:
        if not (isinstance(item, list) and len(item) == 2 and isinstance(item[0], str) and whole(item[1])):
            raise InvalidFacts("each count is [name, number]")
        out.append((item[0], item[1]))
    return out


def whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def moment(value, optional=False):
    if value is None and optional:
        return None
    if not isinstance(value, str):
        raise InvalidFacts("a time must be a string")
    try:
        return datetime.fromisoformat(value)
    except ValueError as error:
        raise InvalidFacts(str(error)) from error


def optional_string(value):
    if value is not None and not isinstance(value, str):
        raise InvalidFacts("expected a string")
    return value or None


def story_facts(value):
    """The request's facts as titles.StoryFacts: names and places in Chinese,
    countries as ISO codes, times as the photos' local wall clock."""
    if not isinstance(value, dict):
        raise InvalidFacts("facts must be an object")
    kind = value.get("kind")
    if kind not in KINDS or not isinstance(value.get("key"), str):
        raise InvalidFacts(f"kind must be one of {KINDS}, with a key")
    try:
        today = date.fromisoformat(value.get("today"))
    except (TypeError, ValueError) as error:
        raise InvalidFacts("today must be a date") from error
    start, end = moment(value.get("start")), moment(value.get("end"))
    photos, located = value.get("photos"), value.get("located", 0)
    if not whole(photos) or not photos or not whole(located) or end < start:
        raise InvalidFacts("photos must be a positive count, located a count, end not before start")
    days, visit = value.get("days"), value.get("visit")
    destination_days = value.get("destinationDays", [])
    if not (days is None or whole(days)) or not (visit is None or whole(visit)) or not isinstance(destination_days, list) \
            or not all(whole(d) for d in destination_days):
        raise InvalidFacts("days, visit and destinationDays must be counts")
    level = value.get("mainLevel")
    if level is not None and level not in LEVELS:
        raise InvalidFacts(f"mainLevel must be one of {LEVELS}")
    subjects = strings(value.get("subjects", []), titles.PEOPLE_MAX)
    if kind.startswith("person_") and len(subjects) < (2 if kind == "person_together" else 1):
        raise InvalidFacts("a person story names its subjects")
    label = optional_string(value.get("label"))
    if kind == "theme" and not label:
        raise InvalidFacts("a theme story names its label")
    codes = strings(value.get("countries", []), 50)
    return titles.StoryFacts(
        kind=kind, key=value["key"], today=today, start=start, end=end, photos=photos,
        people=counts(value.get("people", [])), cities=counts(value.get("cities", [])),
        provinces=counts(value.get("provinces", [])), located=located,
        home_cities=frozenset(strings(value.get("homeCities", []), 50)), label=label, subjects=subjects,
        destinations=strings(value.get("destinations", []), 10), destination_days=destination_days, days=days,
        countries=list(dict.fromkeys(titles.COUNTRY_NAMES[c] for c in codes if c in titles.COUNTRY_NAMES)),
        visit=visit, previous_visit=moment(value.get("previousVisit"), optional=True), main_level=level)


def key_photos(value):
    """The request's key photos as titles.KeyPhoto, p1 first: each with its
    capture time, place and named people, and its caption from describe_photos.

    The text a card shows for a photo is memories_generate.key_photos': the
    structured description (date and place), then the caption.
    """
    if not isinstance(value, list) or not FEWEST_PHOTOS <= len(value) <= MOST_PHOTOS:
        raise InvalidFacts(f"{FEWEST_PHOTOS} to {MOST_PHOTOS} key photos")
    out = []
    for number, photo in enumerate(value, start=1):
        if not isinstance(photo, dict):
            raise InvalidFacts("each key photo is an object")
        when = moment(photo.get("takenAt"), optional=True)
        place = optional_string(photo.get("place"))
        people = strings(photo.get("people", []), 20)
        caption_text = optional_string(photo.get("caption"))
        latitude, longitude = photo.get("latitude"), photo.get("longitude")
        for coordinate, bound in ((latitude, 90), (longitude, 180)):
            if coordinate is not None and not (isinstance(coordinate, (int, float)) and not isinstance(coordinate, bool)
                                               and -bound <= coordinate <= bound):
                raise InvalidFacts("latitude and longitude must be degrees")
        text = titles.structured_description(when, place, [], [])
        if caption_text:
            text = f"{text}；{caption_text}" if text else caption_text
        out.append(titles.KeyPhoto(ref=f"p{number}", key=f"p{number}", taken_at=when, score=None, people=people,
                                   caption=text or None, latitude=latitude, longitude=longitude))
    return out
