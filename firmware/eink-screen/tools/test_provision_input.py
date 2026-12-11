"""Synthetic input regression for provision.py; no device writes and no real credentials.
Runs in make ops-check (unittest discover), or alone: python3 -I firmware/eink-screen/tools/test_provision_input.py
"""
import contextlib
import importlib.util
import io
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

_spec = importlib.util.spec_from_file_location('provision', Path(__file__).with_name('provision.py'))
provision = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(provision)


def run_main(answers, generator=None):
    """Run provision.main() with ANSWERS for its four questions; returns (exit code, subprocess.run mock, output)."""
    values = iter(answers)
    out = io.StringIO()
    with (
        patch.object(provision, 'ask', side_effect=lambda *a, **kw: next(values)),
        patch.object(provision.subprocess, 'run', return_value=generator) as run,
        patch.object(sys, 'argv', ['provision.py', 'SYNTHETIC']),
        contextlib.redirect_stdout(out),
    ):
        code = provision.main()
    return code, run, out.getvalue()


class AskTest(unittest.TestCase):
    def test_keeps_spaces_when_told_not_to_trim(self):
        with patch('builtins.input', return_value=' leading-ssid '):
            self.assertEqual(provision.ask('', trim=False), ' leading-ssid ')
        with patch.object(provision.getpass, 'getpass', return_value=' synthetic-password '):
            self.assertEqual(provision.ask('', secret=True, trim=False), ' synthetic-password ')

    def test_trims_the_token(self):
        with patch.object(provision.getpass, 'getpass', return_value=' synthetic-token '):
            self.assertEqual(provision.ask('', secret=True), 'synthetic-token')

    def test_asks_again_after_an_empty_answer(self):
        with patch('builtins.input', side_effect=['', 'ok']), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(provision.ask(''), 'ok')


class MainTest(unittest.TestCase):
    def test_invalid_input_writes_nothing_and_echoes_no_secret(self):
        code, run, out = run_main(['s' * 33, 'synthetic-secret', 'http://127.0.0.1:8793', 'x' * 32])
        self.assertEqual(code, 2)
        self.assertFalse(run.called)
        self.assertNotIn('synthetic-secret', out)
        self.assertNotIn('x' * 32, out)

    def test_server_schemes(self):
        # 0.2.6: https:// passes validation (the generator is reached; a mocked failure stops before esptool);
        # other schemes, and addresses over 100 characters, do not.
        for url, ok in (('https://hotspot.example.test:8443', True), ('https://nas.example.test', True),
                        ('ftp://nas.example.test', False), ('https://' + 'h' * 93, False)):
            with self.subTest(url=url):
                code, run, out = run_main(['synthetic-ssid', 'synthetic-secret', url, 'x' * 52],
                                          generator=SimpleNamespace(returncode=1))
                self.assertEqual((code, run.call_count), (1, 1) if ok else (2, 0))
                self.assertNotIn('esptool', str(run.call_args_list))
                self.assertNotIn('synthetic-secret', out)
                self.assertNotIn('x' * 52, out)


if __name__ == '__main__':
    unittest.main()
