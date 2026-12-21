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

    def test_needs_an_explicit_port(self):
        out = io.StringIO()
        with (
            patch.object(provision, 'ask') as ask,
            patch.object(provision.subprocess, 'run') as run,
            patch.object(sys, 'argv', ['provision.py', '--no-watch']),
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(provision.main(), 2)
        self.assertFalse(ask.called)
        self.assertFalse(run.called)
        self.assertIn('COM5', out.getvalue())

    def test_writes_with_a_watchdog_reset_and_skips_watching_when_told(self):
        values = iter(['synthetic-ssid', 'synthetic-secret', 'https://nas.example.test', 'x' * 52])

        def fake_run(cmd, **kw):
            if 'esp_idf_nvs_partition_gen' in cmd:
                Path(cmd[-2]).write_bytes(b'nvs')
            return SimpleNamespace(returncode=0)

        with (
            patch.object(provision, 'ask', side_effect=lambda *a, **kw: next(values)),
            patch.object(provision.subprocess, 'run', side_effect=fake_run) as run,
            patch.object(provision, 'watch') as watch,
            patch.object(sys, 'argv', ['provision.py', 'SYNTHETIC', '--no-watch']),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(provision.main(), 0)
        esptool = run.call_args_list[-1].args[0]
        self.assertIn('SYNTHETIC', esptool)
        self.assertEqual(esptool[esptool.index('--after') + 1], 'watchdog_reset')
        self.assertFalse(watch.called)


class JudgeTest(unittest.TestCase):
    """0.2.15: the first ask in the serial log after writing turns into one plain verdict."""

    def test_verdicts(self):
        judge = provision.judge
        self.assertIs(judge('I (4645) device: 服务端（2705 ms）：full 开机；服务端时间 2026-12-11T15:32:55')[0], True)
        self.assertTrue(judge('W (20251) device: 问服务端失败：-1（-1 连不上或超时；401 令牌不对；403 路径不对）')[1]
                        .startswith('连上了 Wi-Fi，但连不到服务端地址'))
        self.assertIn('令牌不对', judge('W (9000) device: 问服务端失败：401（-1 连不上或超时；401 令牌不对；403 路径不对）')[1])
        self.assertIn('不是 A-NAS', judge('W (9000) device: 问服务端失败：404（…）')[1])
        self.assertEqual(
            judge('W (12000) net: 10 秒内没连上 Wi-Fi，最后一次断开原因 201：找不到这个热点：名字不对，或者热点开在 5GHz（这块板只支持 2.4GHz）')[1],
            '没连上 Wi-Fi：找不到这个热点：名字不对，或者热点开在 5GHz（这块板只支持 2.4GHz）。')
        self.assertIn('HTTPS 证书', judge('E (8000) esp-tls-mbedtls: Failed to verify peer certificate!')[1])
        self.assertIn('时间用完', judge('E (27001) device: 醒着超过 27 秒（卡在 next），强制收尾')[1])

    def test_403_and_404_get_different_advice(self):
        # 403 is the device API refusing the internet entry; 404 is an address with a path, or not A-NAS at all.
        forbidden = provision.judge('W (9000) device: 问服务端失败：403（-1 连不上或超时；401 令牌不对；403 路径不对）')
        self.assertEqual(forbidden[0], False)
        self.assertIn('互联网入口', forbidden[1])
        self.assertNotIn('不要带路径', forbidden[1])
        self.assertIn('不要带路径', provision.judge('W (9000) device: 问服务端失败：404（…）')[1])

    def test_answers_that_used_to_wait_out_the_minute(self):
        judge = provision.judge
        self.assertIn('15 分钟', judge('W (9000) device: 问服务端失败：429（…）')[1])
        self.assertIn('过几分钟', judge('W (9000) device: 问服务端失败：503（…）')[1])
        self.assertIn('不是 A-NAS 墨水屏的格式', judge('W (9000) device: 服务端的回答看不懂（12 字节）')[1])
        self.assertIn('错误 500', judge('W (9000) device: 问服务端失败：500（…）')[1])
        for line in ('W (9000) device: 问服务端失败：429（…）', 'W (9000) device: 服务端的回答看不懂（12 字节）'):
            with self.subTest(line=line):
                self.assertIs(judge(line)[0], False)

    def test_lines_that_are_not_verdicts(self):
        for line in ('E (27001) device: 醒着超过 27 秒（卡在 draw），强制收尾',
                     'I (5000) device: Wi-Fi 连上了：900 ms，信号 -40 dBm（快连）', 'I (100) device: [3 ms] next'):
            with self.subTest(line=line):
                self.assertIsNone(provision.judge(line))

    def test_every_verdict_prints_on_a_gbk_console(self):
        # A Chinese Windows console is GBK; a character it cannot encode kills the script at the verdict.
        for _pattern, _ok, words in provision.VERDICTS:
            ('结果：没成。' + words.format('找不到这个热点')).encode('gbk')


class WatchTest(unittest.TestCase):
    def test_reopens_the_port_while_the_board_restarts(self):
        class Gone(Exception):
            pass

        class FakeSerial:
            opened = 0

            def __init__(self, *a, **kw):
                FakeSerial.opened += 1
                if FakeSerial.opened == 1:
                    raise Gone()  # the port vanishes while the board restarts
                self.chunks = [b'\x1b[0;32mI (300) device: Wi-Fi \xe8\xbf\x9e\xe4\xb8\x8a\xe4\xba\x86\xef\xbc\x9a800 ms'
                               b'\x1b[0m\r\nI (31', '00) device: 服务端（2700 ms）：full 开机\r\n'.encode()]

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n):
                return self.chunks.pop(0) if self.chunks else b''

        out = io.StringIO()
        fake = SimpleNamespace(Serial=FakeSerial, SerialException=Gone)
        with (
            patch.dict(sys.modules, {'serial': fake}),
            patch.object(provision.time, 'sleep'),
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(provision.watch('SYNTHETIC', seconds=5), 0)
        self.assertIn('正在问 NAS', out.getvalue())
        self.assertIn('结果：成功', out.getvalue())


if __name__ == '__main__':
    unittest.main()
