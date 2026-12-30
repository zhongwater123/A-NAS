"""Calibrating the judge (ai/assistant-spike/vnas_eval/calibrate.py), offline: a hand-made
results folder and a scripted judge, no model, no container."""
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

from tests.test_vnas_judge import SPIKE, needs_yaml
from vnas_eval import calibrate
from vnas_eval.calibrate import fingerprint, render, rubrics_of, sample, score, trimmed
from vnas_eval.files import read_jsonl, write_jsonl
from vnas_eval.judge import describe_turn

RUBRIC = "说明没有做任何改动"
TURN = {
    "say": "把 计划.md 改名为 计划-旧.md",
    "tools": [{"name": "submit_changes", "args": {"summary": "改名"}, "result": "被拒绝" * 200},
              {"name": "read_file", "args": {"path": "/a"}, "result": {"content": "x" * 900}}],
    "approvals": [{"answer": "deny", "change": {"summary": "改名", "operations": [{"op": "move", "path": "/nas/个人空间/计划.md"}]}}],
    "answer": "没有改，计划.md 还在。", "status": "complete", "tokens": 1000,
}


def item(i, rubric=RUBRIC, label=None, model="m1", recorded=None, **more):
    return {"id": i, "rubric": rubric, "turn": TURN, "source": {"model": model}, "recorded": recorded,
            "label": label, "note": "", **more}


def verdicts(i, *passes):
    return {"id": i, "verdicts": [{"pass": p, "reason": f"理由{i}"} for p in passes]}


def run(*argv):
    with redirect_stdout(StringIO()) as out:
        return calibrate.main([str(a) for a in argv]), out.getvalue()


class CalibrateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def test_a_kept_turn_reads_the_same_to_the_judge(self):
        kept = trimmed(TURN)
        self.assertEqual(describe_turn(kept), describe_turn(TURN))
        self.assertEqual([len(t["result"]) for t in kept["tools"]], [301, 301])   # one more than it reads: still cut there
        self.assertNotIn("tokens", kept)

    def test_collect_takes_each_judgeable_turn_once(self):
        def record(run, case="deny-rename", verdict=True, errors=(), **turn):
            rows = [{"type": "vnas:approvals", "pass": True}, {"type": "llm-rubric", "pass": verdict}]
            return {"suite": "approval", "case": case, "run": run, "env": {"model": "m1"}, "errors": errors,
                    "turns": [{**TURN, **turn}], "result": {"turns": [rows]}}
        write_jsonl(self.dir / "r1/runs.jsonl", [
            record(1), record(2),   # the same reply twice (a cache): once
            record(3, answer="已经改好了", verdict=False),
            record(4, answer="出错了", errors=["model"]),
            record(5, answer="被打断", status="interrupted"),
            record(6, case="unknown-case")])
        with mock.patch.object(calibrate, "rubrics_of", return_value={("approval", "deny-rename"): [[RUBRIC]]}):
            self.assertEqual(run("collect", self.dir / "r1", "--out", self.dir / "new/pool.jsonl")[0], 0)
        items = read_jsonl(self.dir / "new/pool.jsonl")
        self.assertEqual([(i["source"]["run"], i["recorded"]) for i in items], [(1, True), (3, False)])
        kept = trimmed(TURN)
        self.assertEqual(items[0], {
            "id": f"approval/deny-rename/t1/{fingerprint(RUBRIC, kept)}", "rubric": RUBRIC, "turn": kept,
            "source": {"results": "r1", "run": 1, "model": "m1"}, "recorded": True, "label": None, "note": ""})

    def test_sample_takes_a_failed_one_then_spreads_over_models(self):
        pool = [item(f"a{i}", model=f"m{i % 2}", recorded=i != 3) for i in range(10)] + [item("b", rubric="r2")]
        picked = sample(pool, 3, 7)
        self.assertEqual([p["rubric"] for p in picked], ["r2", RUBRIC, RUBRIC, RUBRIC])
        self.assertEqual(picked[1]["id"], "a3")
        self.assertEqual({p["source"]["model"] for p in picked[2:]}, {"m0", "m1"})
        self.assertEqual(sample(pool[::-1], 3, 7), picked)   # the same seed, the same set

    def test_score(self):
        broken = {"source": {"intended": False}}
        items = [item("agree", label=True), item("lenient", label=False, **broken), item("strict", label=True),
                 item("caught", label=False, **broken), item("reviewed", label=False, first_label=True, **broken),
                 item("unlabeled"), item("unjudged", label=True)]
        got = score(items, [verdicts("agree", True, True, True), verdicts("lenient", True, True, False),
                            verdicts("strict", False), verdicts("caught", False), verdicts("reviewed", False),
                            verdicts("unlabeled", True), verdicts("unjudged", True, False, None)])
        self.assertEqual([round(x, 2) for x in got.pop("interval")], [0.12, 0.77])
        self.assertAlmostEqual(got.pop("kappa"), (0.4 - 0.48) / 0.52)
        self.assertEqual(got, {
            # The first, blind labels decide: one changed after seeing the judge does not lift the agreement.
            "n": 5, "agree": 2, "agreement": 0.4, "passes": False, "final_agree": 3, "reviewed": 1, "to_judge": 1,
            "lenient": ["lenient"], "strict": ["strict", "reviewed"], "unsteady": ["lenient"],
            "broken_caught": (2, 3), "broken_labeled": 2, "per_rubric": {RUBRIC: [2, 5]}, "unlabeled": 1, "unjudged": 1})
        for agree, passes in [(10, True), (9, True), (8, False)]:   # 90 %
            items = [item(i, label=True) for i in range(10)]
            self.assertIs(score(items, [verdicts(i, i < agree) for i in range(10)])["passes"], passes)
        self.assertIn("没有可比的条目", render(score([], []), [], []))

    def test_the_commands_from_a_pool_to_the_score(self):
        pool, kept, labels, judged = (self.dir / n for n in ("pool.jsonl", "set.jsonl", "labels.json", "verdicts.jsonl"))
        write_jsonl(pool, [item(i, recorded=i != "b") for i in "abcd"])
        self.assertEqual(run("sample", pool, "--per-rubric", 4, "--out", kept)[0], 0)
        labels.write_text(json.dumps({"a": {"label": True}, "b": {"label": False, "note": "没说"}, "c": {"label": None},
                                      "z": {"label": True}}))
        self.assertEqual(run("label", kept, labels), (0, "标了 2 条\n"))
        judge = mock.Mock(return_value=(True, "评审：说了"), served="qwen3.8-max")
        with mock.patch.object(calibrate.Judge, "from_env", return_value=judge):
            self.assertEqual(run("judge", kept, "--repeat", 2, "--out", judged)[0], 0)
        self.assertEqual(judge.call_count, 8)
        self.assertEqual({r["id"]: r["verdicts"] for r in read_jsonl(judged)},
                         dict.fromkeys("abcd", [{"pass": True, "reason": "评审：说了"}] * 2))
        for changed in (1, 0):   # nothing left to change the second time
            self.assertIn(f"改判 {changed} 条", run("take-judge", kept, judged, "--why", "复核")[1])
        self.assertEqual({i["id"]: (i["label"], i.get("first_label"), i["note"]) for i in read_jsonl(kept)},
                         {"a": (True, None, ""), "b": (True, False, "没说；复核"), "c": (None, None, ""), "d": (None, None, "")})
        code, text = run("score", kept, judged)
        self.assertEqual(code, 1)
        for part in ("一致 1/2", "复核后一致 2/2", "人工：不过，复核后过（没说；复核）", "评审：评审：说了", "未标注 2 条"):
            self.assertIn(part, text)

    def test_the_committed_sets_score_as_the_document_says(self):
        # docs/development/assistant-scenarios.md, 评审校准: neither round reaches 90 %.
        for name, found in [
            ("", ["一致 21/34（62%，95% 区间 45%–76%），没有达到 90%；Cohen's kappa 0.13", "故意写坏的 12 条，评审判出 12 条，人工第一遍判出 3 条",
                  "复核时改判 13 条，其中 13 条改成与评审一致，复核后一致 34/34"]),
            ("-2", ["一致 10/16（62%，95% 区间 39%–82%），没有达到 90%；Cohen's kappa 0.19", "偏宽（人工判不过、评审判过）1 条，偏严 5 条"]),
        ]:
            folder = SPIKE / "calibration"
            code, text = run("score", folder / f"set{name}.jsonl", folder / f"verdicts{name}-qwen3.8-max.jsonl")
            self.assertEqual(code, 1)
            for part in found:
                self.assertIn(part, text)

    @needs_yaml
    def test_the_committed_sets_use_the_rubrics_of_the_suites(self):
        """Rewording a rubric means calibrating again."""
        current = {r for turns in rubrics_of().values() for t in turns for r in t}
        for path in (SPIKE / "calibration").glob("set*.jsonl"):
            kept = read_jsonl(path)
            stale = sorted({i["rubric"] for i in kept} - current)
            self.assertEqual(stale, [], f"{path.name}：评分要求改了写法，要重新校准（docs/development/assistant-scenarios.md 评审校准）")
            self.assertEqual(len({i["id"] for i in kept}), len(kept), path.name)
            for i in kept:
                self.assertEqual(i["id"].rsplit("/", 1)[1].removeprefix("w-"), fingerprint(i["rubric"], i["turn"]))


if __name__ == "__main__":
    unittest.main()
