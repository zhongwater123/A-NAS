"""Simulate USB power-off, an unavailable port, and a successful reconnect.
Runs in make ops-check (unittest discover), or alone: python3 -I firmware/eink-screen/tools/test_serial_capture.py
pyserial is not needed: every serial.Serial is a mock, and without pyserial a stand-in module takes its place.
"""
import importlib.util
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


def _load_capture():
    try:
        import serial  # noqa: F401
    except ImportError:
        stand_in = types.ModuleType('serial')

        class SerialException(OSError):  # pyserial's is an OSError too
            pass

        stand_in.SerialException = SerialException
        stand_in.Serial = None
        with patch.dict(sys.modules, {'serial': stand_in}):
            return _exec_capture()
    return _exec_capture()


def _exec_capture():
    spec = importlib.util.spec_from_file_location('capture', Path(__file__).with_name('serial_log.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


capture = _load_capture()


class SerialCaptureTest(unittest.TestCase):
    def test_interruption(self):
        with tempfile.TemporaryDirectory() as directory:
            log_path = Path(directory) / 'log.txt'
            log_path.write_bytes(b'before capture\n')
            initial = Mock(dtr=True, rts=False, in_waiting=64)
            initial.read.side_effect = [
                b'final line before disconnect\n',
                capture.serial.SerialException('synthetic disconnect'),
            ]
            resumed = Mock(dtr=True, rts=False, in_waiting=64)
            resumed.read.return_value = b'after reconnect\n'
            argv = ['serial_log.py', 'SYNTHETIC', '1', str(log_path), '--reset', '--reconnect', '--quiet']
            with (
                patch.object(sys, 'argv', argv),
                patch.object(capture.serial, 'Serial', side_effect=[initial, OSError('not yet connected'), resumed]) as opened,
                patch.object(capture.time, 'monotonic', side_effect=[0, .1, .2, .3, .4, .5, .6, 1.1]),
                patch.object(capture.time, 'sleep'),
            ):
                self.assertEqual(capture.main(), 0)
            result = log_path.read_text(encoding='utf-8')

        self.assertEqual(len(opened.call_args_list), 3)
        self.assertTrue(all(call.kwargs['timeout'] == 0 for call in opened.call_args_list))
        self.assertTrue(result.startswith('before capture\n'))
        self.assertEqual(result.count('串口断开'), 1)
        self.assertEqual(result.count('串口已重新连接'), 1)
        self.assertLess(result.index('final line before disconnect'), result.index('串口断开'))
        self.assertLess(result.index('串口断开'), result.index('after reconnect'))
        # --reset pulses the first connection only; a reconnection leaves the board running.
        self.assertEqual((initial.dtr, initial.rts), (False, False))
        self.assertEqual((resumed.dtr, resumed.rts), (True, False))
        initial.close.assert_called_once()
        resumed.close.assert_called_once()


if __name__ == '__main__':
    unittest.main()
