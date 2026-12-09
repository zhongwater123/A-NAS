"""Simulate USB power-off, an unavailable port, and a successful reconnect."""
import importlib.util
import sys
import tempfile
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('capture', Path(__file__).with_name('serial_log.py'))
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)


def test_interruption():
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
            assert capture.main() == 0
        result = log_path.read_text()

    assert len(opened.call_args_list) == 3
    assert all(call.kwargs['timeout'] == 0 for call in opened.call_args_list)
    assert result.startswith('before capture\n')
    assert result.count('串口断开') == 1
    assert result.count('串口已重新连接') == 1
    assert result.index('final line before disconnect') < result.index('串口断开') < result.index('after reconnect')
    assert initial.dtr is False and initial.rts is False
    assert resumed.dtr is True and resumed.rts is False
    initial.close.assert_called_once()
    resumed.close.assert_called_once()


if __name__ == '__main__':
    test_interruption()
    print('Serial capture behavior: append, interruption marker, reconnect, no repeated reset, close: passed')
