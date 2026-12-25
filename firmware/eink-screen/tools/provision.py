"""把 Wi-Fi 名称、密码、服务端地址和设备令牌写进板子的 nvs 分区（0x9000）。

由用户自己在终端里运行。密码和令牌用隐藏输入，脚本不打印、不存盘：
CSV 和生成的 nvs.bin 只放在临时文件夹里，烧完就删。

用法（这个 Python 要装着 esp-idf-nvs-partition-gen 和 esptool，见 firmware/eink-screen/README.md）：
    python -I firmware\\eink-screen\\tools\\provision.py COM5            # 写完重启板子，看它第一次来问成没成（最多 60 秒）
    python -I firmware\\eink-screen\\tools\\provision.py COM5 --no-watch # 只写，不看
串口必须写明（Windows 是 COMx，macOS 是 /dev/cu.usbmodem…），不猜默认值，免得写到别的设备上。
本机开发时用 ESP-IDF 自带的 Python：C:\\Espressif\\python_env\\idf5.4_py3.11_env\\Scripts\\python.exe

令牌来自 A-NAS「设置 → 墨水屏 → 添加墨水屏」，只显示一次。
服务端地址：NAS 局域网入口写 http://<NAS 地址>；直连热点写 https://<热点域名>[:端口]（要固件 0.2.6 起）。
固件读的是 nvs 里 cfg 命名空间的 ssid、pass、server、token 四项（device/main/main.c）。
"""
from __future__ import annotations

import csv
import getpass
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

NVS_OFFSET = "0x9000"   # 和 device/partitions.csv 一致
NVS_SIZE = "0x6000"


def ask(prompt: str, secret: bool = False, default: str = "", trim: bool = True) -> str:
    while True:
        v = getpass.getpass(prompt) if secret else input(prompt)
        if trim:
            v = v.strip()
        v = v or default
        if v:
            return v
        print("不能为空，再输一次。")


# 写完以后看板子第一次来问：固件串口日志里的这几句（device/main/main.c、net.c）对应一句大白话。
# 0.2.15 起：服务端地址写错时，屏连着热点却一直问不到，以前要到 NAS 设置页才看得出来。日志里没有密码和令牌。
VERDICTS = [
    (re.compile(r"服务端（\d+ ms）"), True, "成功：NAS 认得这块屏，屏马上会刷新。"),
    (re.compile(r"问服务端失败：401"), False,
     "令牌不对，或者这块屏已经在 NAS 上移除了：在「设置 → 墨水屏」重新添加，再运行一次本脚本。"),
    # 403：设备接口只在家里的网络上答（internal/httpapi/device.go），走互联网入口的一律拒绝。
    (re.compile(r"问服务端失败：403"), False,
     "这个地址是 NAS 的互联网入口，墨水屏只能走家里的网络：服务端地址写 NAS 的局域网入口或直连热点"
     "（对照 NAS「设置 → 网络」页面）。"),
    (re.compile(r"问服务端失败：404"), False,
     "连得上这个地址，但它不是 A-NAS 的墨水屏接口：服务端地址只写到域名和端口，后面不要带路径。"),
    # 429：这个地址最近交过几次不对的令牌，NAS 让它等一会儿，最长 15 分钟（internal/accounts/signin.go 的 maxWait）。
    (re.compile(r"问服务端失败：429"), False,
     "NAS 让这块屏等一会儿再来：最近从这里交过几次不对的令牌，最长要等 15 分钟。"
     "刚移除又重新添加的屏也会这样；令牌没错的话，等一会儿按一下 PWR。"),
    (re.compile(r"问服务端失败：503"), False,
     "NAS 暂时取不到数据（刚开机、正在升级，或者数据盘不在线）：过几分钟按一下 PWR；一直这样请管理员看一下 NAS。"),
    (re.compile(r"服务端的回答看不懂"), False,
     "连到的服务端回的不是 A-NAS 墨水屏的格式：服务端地址多半指向了别的服务，对照 NAS「设置 → 网络」页面改正后再运行一次本脚本。"),
    (re.compile(r"(?i)verify peer certificate|certificate verif"), False,
     "HTTPS 证书校验不过：服务端地址里的域名要和 NAS「设置 → 网络」页面给的一模一样，不能写成 IP。"),
    # 上面没列到的状态码：说出码，不要等满 60 秒再猜“板子没重启”。
    (re.compile(r"问服务端失败：(\d{3})"), False,
     "NAS 回了错误 {0}：过几分钟按一下 PWR 再看；一直这样，到 NAS「设置 → 墨水屏」看这块屏最近失败在哪一步。"),
    (re.compile(r"问服务端失败：-1"), False,
     "连上了 Wi-Fi，但连不到服务端地址：多半是地址写错了（对照 NAS「设置 → 网络」页面），"
     "或者 NAS 没开、热点刚打开还没就绪。确认后再运行一次本脚本。"),
    (re.compile(r"秒内没连上 Wi-Fi，最后一次断开原因 \d+：(.+)$"), False, "没连上 Wi-Fi：{0}。"),
    (re.compile(r"还没有设备配置"), False, "板子没读到刚写的配置：再运行一次本脚本。"),
    (re.compile(r"醒着超过 \d+ 秒（卡在 (?:wifi|link|next)"), False,
     "连 Wi-Fi 或问 NAS 一直没等到回话，这次醒来时间用完了：网络太慢或 NAS 没回应，过几分钟按一下 PWR 再看。"),
]
ANSI = re.compile(r"\x1b\[[0-9;]*m")


def judge(line: str) -> tuple[bool, str] | None:
    """一行串口日志对应的结论；不是结论的行返回 None。"""
    for pattern, ok, words in VERDICTS:
        m = pattern.search(line)
        if m:
            return ok, words.format(*m.groups())
    return None


def watch(port: str, seconds: float = 60) -> int:
    """板子重启后读串口，直到看到第一次来问的结果；板子问完会整机关电、串口消失，所以断了就重开。"""
    try:
        import serial  # esptool 自带 pyserial
    except ImportError:
        print("这个 Python 里没有 pyserial，没法看结果；按一下 PWR，在 NAS 设置页看这块屏有没有来过。")
        return 0
    print(f"看板子第一次来问（最多 {int(seconds)} 秒）……")
    end, buf, seen_wifi = time.monotonic() + seconds, b"", False
    while time.monotonic() < end:
        try:
            with serial.Serial(port, 115200, timeout=0.5) as ser:
                while time.monotonic() < end:
                    buf += ser.read(4096)
                    *lines, buf = buf.split(b"\n")
                    for raw in lines:
                        line = ANSI.sub("", raw.decode("utf-8", "replace")).strip()
                        if "Wi-Fi 连上了" in line and not seen_wifi:
                            seen_wifi = True
                            print("Wi-Fi 连上了，正在问 NAS……")
                        verdict = judge(line)
                        if verdict:
                            # 不用 ✅ 这类符号：中文 Windows 终端是 GBK，打不出来会直接报错
                            print(("结果：" if verdict[0] else "结果：没成。") + verdict[1])
                            return 0 if verdict[0] else 3
        except (OSError, serial.SerialException):
            time.sleep(0.3)   # 重启、关机时串口会消失一会儿
    print(f"{int(seconds)} 秒内没看到结果：板子可能没重启。按一下 PWR，再到 NAS「设置 → 墨水屏」看这块屏有没有来过。")
    return 3


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        print("要写明串口：Windows 如 COM5（设备管理器里看），macOS 如 /dev/cu.usbmodem…。")
        return 2
    port = args[0]
    watching = "--no-watch" not in sys.argv[1:]
    print("会写进板子的 nvs 分区。密码和令牌输入时不显示。")
    ssid = ask("Wi-Fi 名称（板子只支持 2.4GHz）：", trim=False)
    pw = ask("Wi-Fi 密码（不显示）：", secret=True, trim=False)
    server = ask("服务端地址（NAS 的局域网入口如 http://192.168.1.23，直连热点如 https://<热点域名>[:端口]）：").rstrip("/")
    token = ask("设备令牌（不显示）：", secret=True)

    problems = []
    if len(ssid.encode()) > 32:
        problems.append("Wi-Fi 名称超过 32 字节")
    if not 8 <= len(pw.encode()) <= 63:
        problems.append("Wi-Fi 密码应为 8–63 个字符")
    # 固件 0.2.6 起认 https://（用公共根证书包校验证书）；更早的固件只会 http://
    if not server.startswith(("http://", "https://")) or len(server) > 100:
        problems.append("服务端地址要以 http:// 或 https:// 开头，且不超过 100 个字符")
    if not 16 <= len(token) <= 64 or any(c.isspace() for c in token):
        problems.append("令牌长度不对（A-NAS 设置页给的是 52 个字符，原型 add-device 给的是 32 个字符）")
    if problems:
        print("没有写入：" + "；".join(problems))
        return 2
    print(f"令牌 {len(token)} 个字符，密码 {len(pw)} 个字符。")

    with tempfile.TemporaryDirectory(prefix="eink-nvs-") as d:
        csv_path, bin_path = Path(d) / "nvs.csv", Path(d) / "nvs.bin"
        with open(csv_path, "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["key", "type", "encoding", "value"])
            w.writerow(["cfg", "namespace", "", ""])
            for k, v in (("ssid", ssid), ("pass", pw), ("server", server), ("token", token)):
                w.writerow([k, "data", "string", v])
        gen = subprocess.run([sys.executable, "-m", "esp_idf_nvs_partition_gen", "generate",
                              str(csv_path), str(bin_path), NVS_SIZE], capture_output=True, text=True)
        csv_path.unlink()
        if gen.returncode != 0 or not bin_path.exists():
            print("生成 nvs.bin 失败（输出里可能有密码，所以不打印）。返回码", gen.returncode)
            return 1
        print(f"烧写到 {port} 的 {NVS_OFFSET}……")
        # 写完用看门狗重启：这块板从下载模式出来，硬复位有时还停在下载模式（README.md「烧写」一节）
        r = subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "-p", port,
                            "--after", "watchdog_reset", "write_flash", NVS_OFFSET, str(bin_path)])
        bin_path.unlink()
        if r.returncode != 0:
            print("烧写失败：看看板子是不是开着、COM 口对不对，电脑上有没有别的程序占着串口。")
            return 1
    print("写好了。板子会自动重启，按新配置联网。")
    return watch(port) if watching else 0


if __name__ == "__main__":
    sys.exit(main())
