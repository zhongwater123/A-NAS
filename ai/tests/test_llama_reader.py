"""LlamaReader against a stand-in llama-server in this process: what it asks, and what it makes of each answer.

The child process and its socket are real in test_worker_recovery and test_worker_startup.
"""

import base64
import http.client
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from anas_ai import describe, providers
from tests.test_worker import pinned

HEADER = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
# The end of the HTTP answer, and of a connection. An answer without either is followed by silence.
CLOSED, EOF = b"0\r\n\r\n", b""
DONE = b"data: [DONE]\n\n"
CARD = {"camera": "地面", "beats": [{"shot_size": "远景", "what": "雪山"}, {"shot_size": "全景", "what": "走路"},
                                  {"shot_size": "特写", "what": "手"}],
        "process": ["走向雪山"], "summary": "两人走向雪山", "scene": "雪山下"}
THINKING = {"enable_thinking": False}


def token(text, logprob=-0.12512):
    return {"choices": [{"delta": {"content": text}, "finish_reason": None,
                         "logprobs": {"content": [{"token": text, "logprob": logprob}]}}]}


def finish(reason):
    return {"choices": [{"delta": {}, "finish_reason": reason}]}


def usage(prompt_tokens):
    return {"choices": [], "usage": {"prompt_tokens": prompt_tokens}}


ROLE, STOP = {"choices": [{"delta": {"role": "assistant", "content": None}}]}, finish("stop")


def image(data):
    return {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(data).decode()}}


def chunk(*events):
    """Events as llama-server sends them, those in bytes as they are, in one HTTP chunk."""
    body = b"".join(event if isinstance(event, bytes) else b"data: " + json.dumps(event).encode() + b"\n\n"
                    for event in events)
    return b"%x\r\n%s\r\n" % (len(body), body)


def reply(text, reason="stop", prompt_tokens=100):
    """A whole answer of one piece."""
    return HEADER, chunk(token(text), finish(reason), usage(prompt_tokens), DONE)


def described(beats):
    return json.dumps({**CARD, "beats": [{"shot_size": "远景", "what": f"画面 {n}"} for n in range(beats)]})


class Connection(io.RawIOBase):
    """A connection to llama-server, which sends parts in turn and then nothing; a callable part is called instead."""

    def __init__(self, parts):
        self.parts, self.sent, self.shut = list(parts), b"", False

    def sendall(self, data):
        self.sent += data

    def shutdown(self, _how):
        self.shut = True

    def close(self):
        pass

    def makefile(self, _mode):
        return io.BufferedReader(self)

    def readable(self):
        return True

    def readinto(self, buffer):
        while self.parts and callable(self.parts[0]):
            self.parts.pop(0)()
        if self.shut or self.parts[:1] == [EOF]:
            return 0
        if not self.parts:
            raise TimeoutError("llama-server is silent")
        part = self.parts.pop(0)
        size = min(len(buffer), len(part))
        buffer[:size] = part[:size]
        if part[size:]:
            self.parts.insert(0, part[size:])
        return size

    @property
    def body(self):
        return json.loads(self.sent.partition(b"\r\n\r\n")[2])


class LlamaReaderTest(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.files = [*pinned(self.directory, "model", b"language"), *pinned(self.directory, "mmproj", b"vision"),
                      os.path.join(self.directory, "llama.json")]
        Path(self.files[-1]).write_text('{"version": "b11655"}')
        self.answers, self.connections, self.children = [], [], []

        def start(argv, **_options):
            child = mock.Mock(argv=argv)
            child.poll.return_value = None
            self.children.append(child)
            return child

        def connect(connection):
            connection.sock = Connection(self.answers.pop(0))
            self.connections.append(connection.sock)

        self.enterContext(mock.patch.object(providers.subprocess, "Popen", start))
        self.enterContext(mock.patch.object(providers.UnixHTTPConnection, "connect", connect))
        self.ready = self.enterContext(mock.patch.object(providers.LlamaReader, "_ready", return_value=True))
        self.enterContext(mock.patch.object(providers.log, "disabled", True))

    def reader(self, cache_dir=None):
        reader = providers.LlamaReader(["llama-server"], *self.files, threads=2, cache_dir=cache_dir)
        self.addCleanup(reader.release)
        return reader

    def read(self, reader, *parts, kind="text", schema=None, run=None):
        self.answers = [parts]
        return reader.read(b"jpeg", kind, schema, run or reader.run_options())

    def describe(self, reader, *answers, frames=(b"1", b"2", b"3"), duration=6):
        """Describes frames two seconds and a beat apart, which the server meets with answers."""
        self.answers, self.connections = list(answers), []
        return reader.describe(list(frames), [2.0 * n for n in range(len(frames))], list(range(1, len(frames) + 1)),
                               duration, reader.run_options())

    def test_reads_with_the_evaluated_settings(self):
        reader = self.reader()
        with open(self.files[1], encoding="utf-8") as model, open(self.files[3], encoding="utf-8") as mmproj:
            digests = [json.load(file)["sha256"][:12] for file in (model, mmproj)]
        self.assertEqual((reader.model, reader.memory),
                         ("model@{}+mmproj@{}+llama.cpp-b11655+img1024".format(*digests), 2 << 20))
        self.assertEqual(self.read(reader, HEADER, chunk(ROLE, token("第一行")), chunk(token("\n"), STOP), chunk(DONE)),
                         {"text": "第一行\n", "logprobs": [["第一行", -0.1251], ["\n", -0.1251]], "finish": "stop"})
        argv = self.children[0].argv
        self.assertEqual(argv, [
            "llama-server", "-m", self.files[0], "--mmproj", self.files[2], "--host", argv[6], "-c", "8192", "-np", "1",
            "-t", "2", "-tb", "2", "--jinja", "--no-webui", "--cache-ram", "0", "--ctx-checkpoints", "0",
            "--image-max-tokens", "1024", "--load-mode", "mmap"])
        self.assertTrue(argv[6].endswith(".sock"), "only a UNIX socket is allowed to the Worker")
        self.assertTrue(self.connections[0].sent.startswith(b"POST /v1/chat/completions HTTP/1.1\r\n"))
        self.assertEqual(self.connections[0].body, {
            "messages": [{"role": "user", "content": [
                image(b"jpeg"), {"type": "text", "text": providers.OCR_TEXT_PROMPT}]}],
            "temperature": 0, "max_tokens": 2048, "logprobs": True, "cache_prompt": False, "stream": True,
            "chat_template_kwargs": THINKING})
        self.read(reader, *reply("{}"), kind="fields", schema={"金额": ""})
        self.assertEqual(self.connections[1].body["messages"][0]["content"][1]["text"],
                         providers.OCR_FIELDS_PROMPT + '{"金额": ""}')
        self.assertEqual(len(self.children), 1)
        # The server that ended on its own is started again.
        self.children[0].poll.return_value = 1
        self.read(reader, *reply("again"))
        self.assertEqual(len(self.children), 2)
        with self.assertRaises(providers.InvalidInput):
            reader.read(b"", "text", None, reader.run_options())

    def test_an_answer_ends_with_its_done_event_or_with_the_http_answer(self):
        reader = self.reader()
        for parts, text in (
                ([chunk(ROLE, token("书"), STOP, usage(9), DONE)], "书"),
                ([chunk(ROLE, token("书"), STOP), chunk(b"data: [DONE]\r\n\r\n")], "书"),
                ([chunk(token("书"), STOP), CLOSED], "书"),
                # Nothing to read: without a text, [DONE] alone is not trusted.
                ([chunk(ROLE, STOP, DONE), CLOSED], "")):
            with self.subTest(parts):
                reading = self.read(reader, HEADER, *parts)
                self.assertEqual((reading["text"], reading["finish"]), (text, "stop"))
        self.assertEqual(len(self.children), 1)
        self.children[0].terminate.assert_not_called()

    def test_an_answer_that_breaks_off_is_not_a_reading_and_the_next_gets_a_new_server(self):
        half = [HEADER, chunk(token("部分"))]
        for parts, error in (
                ([EOF], http.client.RemoteDisconnected), ([*half, b"10\r\npart", EOF], http.client.IncompleteRead),
                (half, TimeoutError), ([*half, CLOSED], providers.Failed),
                ([*half, chunk(b'data: {"choices": [{"del\n\n')], json.JSONDecodeError),
                ([*half, chunk(b"data: null\n\n")], AttributeError), ([HEADER, chunk(token(["书"]))], TypeError),
                ([b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\n\r\n"], providers.Failed),
                ([b"HTTP/1.1 500 Error\r\nContent-Length: 0\r\n\r\n"], providers.Failed),
                ([*half, chunk(STOP, {"error": {"message": "failed to decode"}})], providers.Failed),
                # [DONE] is no reason to end, nor half an event, nor part of another.
                ([*half, chunk(DONE), CLOSED], providers.Failed), ([*half, chunk(DONE)], TimeoutError),
                ([HEADER, chunk(ROLE, STOP, DONE)], TimeoutError), ([*half, chunk(STOP, DONE[:-1])], TimeoutError),
                ([*half, chunk(STOP, b": a comment\n" + DONE)], TimeoutError)):
            with self.subTest(parts):
                self.children, self.connections, reader = [], [], self.reader()
                with self.assertRaises(error):
                    self.read(reader, *parts)
                self.assertEqual(len(self.connections), 1, "the Worker's caller decides about another attempt")
                self.children[0].terminate.assert_called_once_with()
                self.assertEqual(self.read(reader, *reply("书"))["text"], "书")
                self.assertEqual(len(self.children), 2)

    def test_a_request_the_server_refuses_is_invalid_input(self):
        reader = self.reader()
        for status in (400, 499):
            with self.assertRaisesRegex(providers.InvalidInput, f"{status}: too long"):
                self.read(reader, b"HTTP/1.1 %d No\r\nContent-Length: 8\r\n\r\ntoo long" % status)
        self.assertEqual(self.read(reader, *reply("书"))["text"], "书")
        self.assertEqual(len(self.children), 1)

    def test_a_caller_that_hangs_up_is_let_go_at_once(self):
        def hang_up():
            self.run.terminate = True

        # llama-server notices between two tokens; before the first, and
        # before it is ready, only killing it frees the processor.
        for when, parts, children, killed in (
                ("while the files are hashed", None, 0, False), ("while the server starts", None, 1, True),
                ("while the image is encoded", [hang_up], 1, True),
                ("while it answers", [HEADER, chunk(token("书")), hang_up], 1, False)):
            with self.subTest(when), mock.patch.object(providers, "OCR_START_SECONDS", 5):
                self.children, self.connections, reader = [], [], self.reader()
                self.run = reader.run_options()
                if when == "while the files are hashed":
                    hang_up()
                self.ready.side_effect = hang_up if when == "while the server starts" else None
                with self.assertRaises(providers.Cancelled):
                    self.read(reader, *parts or [], run=self.run)
                self.assertEqual([child.kill.called for child in self.children], [killed] * children)
                self.assertTrue(all(connection.shut for connection in self.connections))
                self.ready.side_effect = None
                self.assertEqual(self.read(reader, *reply("书"))["text"], "书")
                self.assertEqual(len(self.children), 1 if when == "while it answers" else children + 1)
        run = reader.run_options()
        run.terminate, connection = True, Connection([])
        run.attach(connection)
        self.assertTrue(connection.shut, "a caller gone before the connection was made")

    def test_a_loop_ends_the_reading(self):
        reading = self.read(self.reader(), HEADER, chunk(*[token("回单")] * 2000))
        self.assertEqual((reading["finish"], reading["text"]), ("repetition", "回单" * 400))

    def test_a_server_that_does_not_get_ready_is_unavailable(self):
        self.ready.return_value = False
        with (mock.patch.object(providers, "OCR_START_SECONDS", -1),
              self.assertRaisesRegex(providers.Unavailable, "not ready")):
            self.read(self.reader())
        self.children[0].terminate.assert_called_once_with()

    def test_describes_a_card_with_the_prototypes_settings(self):
        answer = self.describe(self.reader(), reply(json.dumps(CARD)))
        self.assertEqual(answer.pop("beats"), [{**beat, "frames": [n, n]} for n, beat in enumerate(CARD["beats"], 1)])
        self.assertEqual({**answer, "beats": CARD["beats"]}, CARD)
        content, schema, _ = describe.request([0, 2, 4], [1, 2, 3], 6)
        parts = [{"type": "text", "text": value} if kind == "text" else image(b"%d" % (value + 1))
                 for kind, value in content]
        self.assertEqual(self.connections[0].body, {
            "messages": [{"role": "system", "content": describe.SYSTEM_PROMPT}, {"role": "user", "content": parts}],
            "temperature": 0.2, "repeat_penalty": 1.1, "max_tokens": 1800,
            "response_format": {"type": "json_schema", "json_schema": {"name": "answer", "schema": schema}},
            "cache_prompt": True, "stream": True, "stream_options": {"include_usage": True},
            "chat_template_kwargs": THINKING})
        with self.assertRaises(providers.InvalidInput):
            self.describe(self.reader(), frames=(b"1", b"", b"3"))

    def test_a_card_is_described_from_as_many_key_frames_as_leave_room_for_the_answer(self):
        reader = self.reader()
        # A key frame of a video filmed upright takes about 485 tokens beside
        # the prompts' 620, so 11 leave the answer its 1,800 of the 8,192; one
        # filmed level takes 165. Without its size, the server decides.
        for count, size, kept in ((14, (512, 910), [0, 1, 3, 4, 5, 7, 8, 9, 10, 12, 13]), (11, (512, 910), range(11)),
                                  (20, (512, 288), range(20)), (20, None, range(20))):
            with self.subTest(count=count, size=size), mock.patch.object(providers, "frame_size", return_value=size):
                frames = [b"frame %d" % n for n in range(count)]
                answer = self.describe(reader, reply(described(len(kept))), frames=frames, duration=40)
                # Each beat names its key frame among all of the card's.
                self.assertEqual([beat["frames"] for beat in answer["beats"]], [[n + 1, n + 1] for n in kept])
                parts = self.connections[0].body["messages"][1]["content"]
                self.assertEqual([part for part in parts if part["type"] == "image_url"], [image(frames[n]) for n in kept])
                self.assertEqual(parts[-2]["text"], f"第 {len(kept)} 张（第 {len(kept)} 组，第 {2 * kept[-1]} 秒）")

    @unittest.skipUnless(importlib.util.find_spec("PIL"), "Pillow is in the AI runtime")
    def test_a_key_frames_tokens_are_estimated_from_its_size(self):
        from PIL import Image

        def jpeg(width, height):
            buffer = io.BytesIO()
            Image.new("RGB", (width, height)).save(buffer, "JPEG")
            return buffer.getvalue()

        upright, level = jpeg(512, 910), jpeg(512, 288)
        # The development machine's count for a frame of 512 × 910; no frame takes more than the server's cap.
        for frames, tokens in (([level, upright, level], 485), ([level] * 3, 165), ([jpeg(2048, 2048)] * 3, 1024 + 21),
                               ([upright, b"not a picture", upright], None)):
            self.assertEqual(providers.describe_frame_tokens(frames), tokens)

    def test_an_answer_that_does_not_fit_is_asked_again_with_a_stronger_penalty(self):
        reader = self.reader()
        bad, good = reply('{"camera": "地面"}'), reply(json.dumps(CARD))
        cut = json.dumps(CARD), "length"
        for answers, penalties, error in (
                ([bad, good], [1.1, 1.2], None), ([bad, bad, bad, good], [1.1, 1.2, 1.3], providers.InvalidResult),
                # An answer of 1,800 tokens that the context had room for, and one that it had not.
                ([reply(*cut, 8192 - 1800), good], [1.1, 1.2], None),
                ([reply(*cut, 8192 - 1800 + 1), good], [1.1], providers.InvalidInput)):
            with self.subTest(penalties=penalties, error=error):
                if error is None:
                    self.assertEqual(self.describe(reader, *answers)["scene"], "雪山下")
                else:
                    with self.assertRaises(error):
                        self.describe(reader, *answers)
                self.assertEqual([connection.body["repeat_penalty"] for connection in self.connections], penalties)

    def test_a_manifest_that_lacks_what_the_reader_takes_from_it_is_refused(self):
        part = {"file": "one.gguf", "sizeBytes": 1, "sha256": "0" * 64}
        for field, value in (("name", None), ("name", " "), ("sha256", None), ("sha256", "0" * 63),
                             ("sizeBytes", True), ("sizeBytes", -1), ("memoryBytes", None), ("parts", 1),
                             ("parts", [None]), ("parts", [{**part, "file": "../one.gguf"}]),
                             ("parts", [{**part, "sizeBytes": None}]), ("parts", [{**part, "sha256": None}])):
            with self.subTest(field=field, value=value), self.assertRaisesRegex(providers.Unavailable, "broken"):
                providers.LlamaReader(["llama-server"], *pinned(self.directory, "broken", **{field: value}),
                                      *self.files[2:])
        with self.assertRaisesRegex(providers.Unavailable, "broken"):  # the vision encoder's
            providers.LlamaReader(["llama-server"], *self.files[:2], *pinned(self.directory, "broken", sha256=None),
                                  self.files[-1])
        for runtime in ("", "null", "[]", "{}", '{"version": 11655}', '{"version": " "}'):
            Path(self.files[-1]).write_text(runtime)
            with self.subTest(runtime), self.assertRaisesRegex(providers.Unavailable, "llama.cpp manifest"):
                self.reader()

    def test_a_model_in_parts_is_checked_part_by_part_and_read_from_the_first(self):
        # As the content packages install it: the parts in one directory, the role's link pointing at the first.
        store = Path(self.directory, "store")
        store.mkdir()
        parts = []
        for name in ("one.gguf", "two.gguf"):
            _, manifest = pinned(store, name, name.encode())
            parts.append({"file": name, **json.loads(Path(manifest).read_text())})
        pinned(self.directory, "model", parts=parts)
        os.remove(self.files[0])
        os.symlink(store / "one.gguf", self.files[0])
        self.read(self.reader(), *reply("书"))
        self.assertEqual(self.children[0].argv[2], os.path.realpath(store / "one.gguf"))
        (store / "two.gguf").write_bytes(b"TWO.gguf")
        with self.assertRaises(providers.Unavailable):
            self.read(self.reader())
        self.assertEqual(len(self.children), 1)

    def test_the_files_are_hashed_before_the_first_start_and_once_while_they_stay_the_same(self):
        cache = Path(self.directory, "cache")
        cache.mkdir()
        with mock.patch.object(providers, "verify_file", wraps=providers.verify_file) as verify:
            def hashed(cache_dir):
                verify.reset_mock()
                self.assertEqual(self.read(self.reader(cache_dir), *reply("书"))["text"], "书")
                return [os.path.basename(check.args[0]) for check in verify.call_args_list]

            self.assertEqual(hashed(cache), ["model", "mmproj"])
            self.assertEqual(hashed(cache), [])
            for mark in cache.iterdir():
                mark.write_bytes(b"\xff\xfe not text")
            self.assertEqual(hashed(cache), ["model", "mmproj"])
            self.assertEqual(hashed(cache / "absent"), ["model", "mmproj"])
        # A file replaced since is hashed again, and nothing is read with it.
        started = len(self.children)
        Path(self.files[0]).write_bytes(b"LANGUAGE")
        with self.assertRaises(providers.Unavailable):
            self.read(self.reader(cache))
        self.assertEqual(len(self.children), started)


class LoopingTest(unittest.TestCase):
    def test_a_unit_repeated_on_and_on_is_a_loop_and_a_documents_lines_are_not(self):
        row = "合计三十五元五角整收款人张三开票李四复核王"
        for text, loop in (
                ("开头" + "回单" * 64, True), ("开头" + "回单" * 63, False), (row * 8, True), (row * 7, False),
                ("单价\n" + "0.00\n" * 8, False),
                # A separator, a fill-in line or a form's blank rows, up to 512 characters.
                ("收据\n" + "=" * 511, False), ("收据\n" + "=" * 512, True),
                ("| 项目 | 金额 |\n" + "|  |  |  |  |\n" * 20, False), ("开头" + "|  |  |  |  |\n" * 40, True),
                ("合计" + " " * 600, False), ("", False)):
            with self.subTest(text[:12], length=len(text)):
                self.assertEqual(providers.looping(text), loop)


if __name__ == "__main__":
    unittest.main()
