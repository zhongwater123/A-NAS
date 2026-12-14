"""The memories' titles in the Worker: the copy of the experiment's rules, and the two operations (standard library only)."""

import ast
import json
import os
import unittest

from anas_ai import memories_title, protocol, providers, titles, worker
from tests.test_worker import WorkerTest, call

HERE = os.path.dirname(__file__)
EXPERIMENT = os.path.join(HERE, "..", "eval", "memories_titles.py")
COPY = os.path.join(HERE, "..", "anas_ai", "titles.py")
FIXTURE = os.path.join(HERE, "..", "..", "internal", "photos", "testdata", "memories-title", "protocol.json")


def definitions(path):
    """{name: source} of a module's top-level functions, classes and assignments."""
    with open(path, encoding="utf-8") as file:
        source = file.read()
    found = {}
    for node in ast.parse(source).body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            found[node.name] = ast.get_source_segment(source, node)
        elif isinstance(node, ast.Assign):
            found[ast.get_source_segment(source, node.targets[0])] = ast.get_source_segment(source, node)
    return found


class CopyTest(unittest.TestCase):
    def test_the_rules_are_the_experiments_unchanged(self):
        # anas_ai.titles is ai/eval/memories_titles.py without its command line,
        # blind sheets and client: a rule changed in one and not the other fails here.
        experiment, copy = definitions(EXPERIMENT), definitions(COPY)
        self.assertGreater(len(copy), 150)
        for name, source in copy.items():
            self.assertEqual(source, experiment.get(name), f"{name} differs from ai/eval/memories_titles.py")
        left_out = set(experiment) - set(copy)
        self.assertEqual(left_out, {"LlamaClient", "BLIND_HEADER", "key_path", "write_blind", "blind_sheet",
                                    "blind_order", "blind_score", "main"})


def load_fixture():
    with open(FIXTURE, encoding="utf-8") as file:
        return json.load(file)


class TitleTest(unittest.TestCase):
    start, image = WorkerTest.start, WorkerTest.image

    def reader(self, fake=None):
        fake = fake or providers.FakeReader()
        path, _ = self.start(providers.FakeProvider(dimensions=8), reader=worker.Detector(fake))
        return path, fake

    def test_the_fake_answers_as_the_shared_fixture_says(self):
        fixture = load_fixture()
        path, _ = self.reader()
        photos = fixture["describe_photos"]
        response = call(path, {"op": "describe_photos"}, images=[self.image(p.encode()) for p in photos["photos"]])
        self.assertEqual(response, photos["answer"])
        title = fixture["write_title"]
        self.assertEqual(call(path, title["request"]), title["answer"])
        self.assertEqual(title["answer"]["title"]["source"], "model")

    def test_a_caption_that_guesses_is_asked_again_for_what_is_visible(self):
        fake = providers.FakeReader(captions=["一个人在河边远眺"])
        asked = []

        def caption(data, prompt, run):
            asked.append(prompt)
            return "一个人在河边远眺" if len(asked) == 1 else "一个人站在河边"
        fake.caption = caption
        self.assertEqual(memories_title.caption(fake, b"photo", providers.ReadingRun()), "一个人站在河边")
        self.assertEqual(asked, [titles.CAPTION_PROMPT, titles.CAPTION_PROMPT_VISIBLE])

    def test_a_rejected_answer_is_sent_back_once_then_the_template_stands(self):
        request = load_fixture()["write_title"]["request"]
        good = json.dumps({"mainline": "一件事", "theme": "海边", "title": "海边的一天", "subtitle": "",
                           "segments": [{"photos": ["p1"], "line": "", "weight": 5}]}, ensure_ascii=False)
        stranger = good.replace("海边的一天", "和小红的一天")
        path, _ = self.reader(providers.FakeReader(plans=[stranger, good]))
        answer = call(path, request)["title"]
        self.assertEqual((answer["title"], answer["source"]), ("海边的一天", "model"))
        self.assertEqual(len(answer["rejected"]), 1)
        self.assertIn("小红", answer["rejected"][0][0])
        path, _ = self.reader(providers.FakeReader(plans=[stranger]))
        answer = call(path, request)["title"]
        self.assertEqual(answer["source"], "template")
        self.assertEqual(len(answer["rejected"]), 2)
        self.assertNotIn("小红", answer["title"])

    def test_requests_out_of_bounds_are_refused(self):
        path, _ = self.reader()
        request = load_fixture()["write_title"]["request"]
        facts = request["facts"]
        for change in ({"facts": None}, {"facts": {**facts, "kind": "holiday"}}, {"facts": {**facts, "photos": 0}},
                       {"facts": {**facts, "end": "2023-12-13T10:00:00"}}, {"facts": {**facts, "today": "today"}},
                       {"facts": {**facts, "people": [["小明", -1]]}}, {"facts": {**facts, "kind": "theme"}},
                       {"facts": {**facts, "kind": "person_together", "subjects": ["小明"]}},
                       {"photos": []}, {"photos": request["photos"] * 2}, {"photos": [{"latitude": 91}]},
                       {"names": "小明"}, {"places": [1]}):
            self.assertEqual(call(path, {**request, **change})["error"]["code"], protocol.CODE_INVALID_REQUEST, change)
        self.assertEqual(call(path, {"op": "describe_photos"})["error"]["code"], protocol.CODE_INVALID_REQUEST)
        images = [self.image(b"photo %d" % n) for n in range(6)]
        self.assertEqual(call(path, {"op": "describe_photos"}, images=images)["error"]["code"],
                         protocol.CODE_INVALID_REQUEST)
        self.assertEqual(call(path, {"op": "describe_photos"}, images=[self.image(b"")])["error"]["code"],
                         protocol.CODE_INVALID_INPUT)

    def test_titles_are_unavailable_without_a_reader(self):
        path, _ = self.start(providers.FakeProvider(dimensions=8), reader=worker.Detector(reason="no OCR model"))
        request = load_fixture()["write_title"]["request"]
        self.assertEqual(call(path, request)["error"], {"code": protocol.CODE_UNAVAILABLE, "message": "no OCR model"})


if __name__ == "__main__":
    unittest.main()
