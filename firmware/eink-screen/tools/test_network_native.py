"""Compile the actual protocol/HTTP/Wi-Fi/wake-logic C code with transport stubs and UBSan (or EINK_SANITIZERS override).
Needs a host C compiler (CC, default cc) and cJSON's cJSON.c and cJSON.h (CJSON_DIR); no device or credentials.
`make firmware-test` fetches the cJSON that ESP-IDF v5.4.4 pins, checks its SHA-256 and runs this.
By hand, from the repository root (on Windows, inside WSL):
  CJSON_DIR="$(firmware/eink-screen/tools/fetch-cjson.sh)" python3 firmware/eink-screen/tools/test_network_native.py
An ESP-IDF v5.4.4 checkout also does: IDF_PATH=<esp-idf-v5.4.4> without CJSON_DIR takes its components/json/cJSON.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

FW = Path(__file__).resolve().parents[1]      # firmware/eink-screen
REPO = FW.parents[1]                          # A-NAS 仓库根
CC = os.environ.get('CC', 'cc')
SAN = '-fsanitize=' + os.environ.get('EINK_SANITIZERS', 'undefined')
# net.c 用到 strnlen/strlcpy，-std=c11 下 glibc 要 _DEFAULT_SOURCE 才声明；没声明的函数直接报错，不靠隐式声明蒙混过去
STRICT = ['-D_DEFAULT_SOURCE', '-Werror=implicit-function-declaration']
NATIVE = FW / 'tests/native'
MAIN = FW / 'device/main'


def cjson_dir() -> Path:
    if os.environ.get('CJSON_DIR'):
        found = Path(os.environ['CJSON_DIR'])
    elif os.environ.get('IDF_PATH'):
        found = Path(os.environ['IDF_PATH']) / 'components/json/cJSON'
    else:
        sys.exit('set CJSON_DIR (firmware/eink-screen/tools/fetch-cjson.sh prints it), or run make firmware-test')
    if not (found / 'cJSON.c').is_file() or not (found / 'cJSON.h').is_file():
        sys.exit(f'no cJSON.c and cJSON.h in {found}')
    return found


def build_and_run(name: str, flags: list[str], sources: list[Path], args: tuple[str, ...] = ()) -> None:
    with tempfile.TemporaryDirectory(prefix=f'eink-{name}-') as d:
        exe = Path(d) / name
        subprocess.run([CC, '-std=c11', '-g', *STRICT, *flags, '-fno-omit-frame-pointer',
                        *map(str, sources), '-lm', '-o', str(exe)], check=True)
        subprocess.run([str(exe), *args], check=True)


def main() -> None:
    cjson = cjson_dir()
    build_and_run('network-tests', [SAN, f'-I{NATIVE}', f'-I{MAIN}', f'-I{cjson}'],
                  [NATIVE / 'network_test.c', MAIN / 'protocol.c', MAIN / 'http_fetch.c', cjson / 'cJSON.c'])
    build_and_run('wifi-tests', [SAN, f'-I{NATIVE}', f'-I{MAIN}'], [NATIVE / 'wifi_test.c'])
    # Wake cycle decisions and screen-slot storage: pure C, no ESP-IDF headers at all.
    build_and_run('wake-tests', ['-Wall', '-Werror', SAN, f'-I{MAIN}'],
                  [NATIVE / 'wake_test.c', MAIN / 'wake_logic.c', MAIN / 'slot_store.c'])
    # 两个手写二进制解码（nvs 小状态、Flash 图槽）的 fuzz 测试：固定种子，带 AddressSanitizer 查越界读写
    build_and_run('decoder-fuzz', ['-O1', '-Wall', '-Werror', '-fsanitize=address,undefined',
                                   '-fno-sanitize-recover=all', f'-I{MAIN}'],
                  [NATIVE / 'decoder_fuzz.c', MAIN / 'wake_logic.c', MAIN / 'slot_store.c'])
    # 与家庭服务共用的设备接口样例（internal/eink/testdata/device/）：固件和 Go 两边读同一份
    build_and_run('contract-tests', ['-Wall', '-Werror', SAN, f'-I{NATIVE}', f'-I{MAIN}', f'-I{cjson}'],
                  [NATIVE / 'contract_test.c', MAIN / 'protocol.c', MAIN / 'wake_logic.c', cjson / 'cJSON.c'],
                  (str(REPO / 'internal/eink/testdata/device'),))


if __name__ == '__main__':
    main()
