"""把 Wi-Fi 名称、密码、服务端地址和设备令牌写进板子的 nvs 分区（0x9000）。

由用户自己在终端里运行。密码和令牌用隐藏输入，脚本不打印、不存盘：
CSV 和生成的 nvs.bin 只放在临时文件夹里，烧完就删。

用法（这个 Python 要装着 esp-idf-nvs-partition-gen 和 esptool，见 firmware/eink-screen/README.md）：
    python -I firmware\\eink-screen\\tools\\provision.py COM5
本机开发时用 ESP-IDF 自带的 Python：C:\\Espressif\\python_env\\idf5.4_py3.11_env\\Scripts\\python.exe

令牌来自 A-NAS「设置 → 墨水屏 → 添加墨水屏」，只显示一次。
服务端地址：NAS 局域网入口写 http://<NAS 地址>；直连热点写 https://<热点域名>[:端口]（要固件 0.2.6 起）。
固件读的是 nvs 里 cfg 命名空间的 ssid、pass、server、token 四项（device/main/main.c）。
"""
from __future__ import annotations

import csv
import getpass
import subprocess
import sys
import tempfile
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


def main() -> int:
    port = sys.argv[1] if len(sys.argv) > 1 else "COM5"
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
        r = subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32s3", "-p", port,
                            "write_flash", NVS_OFFSET, str(bin_path)])
        bin_path.unlink()
        if r.returncode != 0:
            print("烧写失败：看看板子是不是开着、COM 口对不对，电脑上有没有别的程序占着串口。")
            return 1
    print("写好了。板子会自动重启，按新配置联网。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
