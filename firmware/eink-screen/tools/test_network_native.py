"""Compile the actual protocol/HTTP/Wi-Fi/wake-logic C code with transport stubs and UBSan (or EINK_SANITIZERS override).
Needs a host C compiler (CC, default cc) and the ESP-IDF checkout (cJSON, via IDF_PATH); no device or credentials.
From the repository root (on Windows, inside WSL):
  IDF_PATH=<esp-idf-v5.4.4> python3 firmware/eink-screen/tools/test_network_native.py
"""
import os,subprocess,tempfile
from pathlib import Path
FW=Path(__file__).resolve().parents[1]      # firmware/eink-screen
REPO=FW.parents[1]                          # A-NAS 仓库根
IDF=Path(os.environ.get('IDF_PATH',Path.home()/'.local/share/eink/sdk/esp-idf-v5.4.4'))
CC=os.environ.get('CC','cc')
SAN='-fsanitize='+os.environ.get('EINK_SANITIZERS','undefined')
# net.c 用到 strnlen/strlcpy，-std=c11 下 glibc 要 _DEFAULT_SOURCE 才声明；没声明的函数直接报错，不靠隐式声明蒙混过去
STRICT=['-D_DEFAULT_SOURCE','-Werror=implicit-function-declaration']
NATIVE=FW/'tests/native'
MAIN=FW/'device/main'
with tempfile.TemporaryDirectory(prefix='eink-native-') as d:
 exe=Path(d)/'network-tests'
 subprocess.run([CC,'-std=c11','-g',*STRICT,SAN,'-fno-omit-frame-pointer',
  '-I'+str(NATIVE),'-I'+str(MAIN),'-I'+str(IDF/'components/json/cJSON'),
  str(NATIVE/'network_test.c'),str(MAIN/'protocol.c'),
  str(MAIN/'http_fetch.c'),str(IDF/'components/json/cJSON/cJSON.c'),'-lm','-o',str(exe)],check=True)
 subprocess.run([str(exe)],check=True)

with tempfile.TemporaryDirectory(prefix='eink-wifi-native-') as d:
 exe=Path(d)/'wifi-tests'
 subprocess.run([CC,'-std=c11','-g',*STRICT,SAN,'-fno-omit-frame-pointer',
  '-I'+str(NATIVE),'-I'+str(MAIN),
  str(NATIVE/'wifi_test.c'),'-o',str(exe)],check=True)
 subprocess.run([str(exe)],check=True)

# Wake cycle decisions and screen-slot storage: pure C, no ESP-IDF headers at all.
with tempfile.TemporaryDirectory(prefix='eink-wake-native-') as d:
 exe=Path(d)/'wake-tests'
 subprocess.run([CC,'-std=c11','-g','-Wall','-Werror',*STRICT,SAN,'-fno-omit-frame-pointer',
  '-I'+str(MAIN),
  str(NATIVE/'wake_test.c'),str(MAIN/'wake_logic.c'),str(MAIN/'slot_store.c'),'-o',str(exe)],check=True)
 subprocess.run([str(exe)],check=True)

# 两个手写二进制解码（nvs 小状态、Flash 图槽）的 fuzz 测试：固定种子，带 AddressSanitizer 查越界读写
with tempfile.TemporaryDirectory(prefix='eink-fuzz-native-') as d:
 exe=Path(d)/'decoder-fuzz'
 subprocess.run([CC,'-std=c11','-g','-O1','-Wall','-Werror',*STRICT,'-fsanitize=address,undefined','-fno-sanitize-recover=all',
  '-fno-omit-frame-pointer','-I'+str(MAIN),
  str(NATIVE/'decoder_fuzz.c'),str(MAIN/'wake_logic.c'),str(MAIN/'slot_store.c'),'-o',str(exe)],check=True)
 subprocess.run([str(exe)],check=True)

# 与家庭服务共用的设备接口样例（internal/eink/testdata/device/）：固件和 Go 两边读同一份
with tempfile.TemporaryDirectory(prefix='eink-contract-native-') as d:
 exe=Path(d)/'contract-tests'
 subprocess.run([CC,'-std=c11','-g','-Wall','-Werror',*STRICT,SAN,'-fno-omit-frame-pointer',
  '-I'+str(NATIVE),'-I'+str(MAIN),'-I'+str(IDF/'components/json/cJSON'),
  str(NATIVE/'contract_test.c'),str(MAIN/'protocol.c'),str(MAIN/'wake_logic.c'),
  str(IDF/'components/json/cJSON/cJSON.c'),'-lm','-o',str(exe)],check=True)
 subprocess.run([str(exe),str(REPO/'internal/eink/testdata/device')],check=True)
