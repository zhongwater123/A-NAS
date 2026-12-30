"""Capture serial logs without resetting unless --reset is explicitly requested.
Usage: python -I serial_log.py PORT SECONDS OUTPUT [--reset] [--reconnect] [--quiet]
--reconnect retries the same port after a USB interruption; it never resets on reconnection.
Every interruption is written into the log, so acceptance cannot silently hide capture gaps.
"""
import codecs
import sys
import time

import serial


def drain(port, end, write):
    while time.monotonic() < end:
        # A blocking read can collect bytes and then raise on power-off, losing
        # those bytes. Fetch what is buffered with a nonblocking read instead.
        try:
            chunk = port.read(min(port.in_waiting or 1, 4096))
        except OSError:
            return False
        if chunk:
            write(chunk)
        else:
            time.sleep(.02)
    return True


def main() -> int:
    flags = {'--reset', '--reconnect', '--quiet'}
    args = [a for a in sys.argv[1:] if a not in flags]
    if len(args) != 3:
        print(__doc__)
        return 2
    port, seconds, output = args
    end = time.monotonic() + float(seconds)
    reset_pending = '--reset' in sys.argv
    reconnect = '--reconnect' in sys.argv
    quiet = '--quiet' in sys.argv
    disconnected = False
    decoder = codecs.getincrementaldecoder('utf-8')('replace')

    with open(output, 'ab') as log:
        def write(data):
            log.write(data)
            log.flush()
            if not quiet:
                sys.stdout.write(decoder.decode(data))
                sys.stdout.flush()

        def mark(message, suffix=''):
            timestamp = time.strftime('%Y-%m-%d %H:%M:%S')
            write(f'\n{message} {timestamp}{suffix}\n'.encode())

        mark('===== 开始抓日志', ' =====')
        try:
            while time.monotonic() < end:
                connection = None
                try:
                    try:
                        connection = serial.Serial(port, 115200, timeout=0)
                        if reset_pending:
                            connection.dtr = False
                            connection.rts = True
                            time.sleep(.1)
                            connection.rts = False
                            reset_pending = False
                    except OSError:
                        pass
                    else:
                        if disconnected:
                            mark('[采集] 串口已重新连接')
                            disconnected = False
                        if drain(connection, end, write):
                            break
                finally:
                    if connection is not None:
                        connection.close()
                if not disconnected:
                    mark('[采集] 串口断开或暂不可用')
                    disconnected = True
                if not reconnect:
                    break
                time.sleep(.1)
        except KeyboardInterrupt:
            pass
    print(f'\n日志存在 {output}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
