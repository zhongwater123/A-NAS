"""把图转成屏幕要的 1 位原始格式：800×480、每行 100 字节、高位在前、1 = 白 0 = 黑，共 48000 字节。
和服务端 /screen.bin 同一个写法（render.to_bin），这里用来在服务端改完之前、或者不联网时，把图直接放进固件。

用法：
  python -I png2bin.py <输入 PNG 或 http 地址> <输出 .bin>
例如：
  python -I png2bin.py "http://127.0.0.1:8793/screen.png?mode=bw&now=2026-11-13T09:00" screen.bin
"""
import io
import sys
import urllib.request
from pathlib import Path

from PIL import Image

W, H = 800, 480


def to_bin(im: Image.Image) -> bytes:
    if im.size != (W, H):
        raise SystemExit(f"图的大小是 {im.size}，要 {W}×{H}")
    data = im.convert("1", dither=Image.Dither.NONE).tobytes()
    if len(data) != W * H // 8:
        raise SystemExit(f"转出来 {len(data)} 字节，要 {W * H // 8}")
    return data


def main():
    src, out = sys.argv[1], sys.argv[2]
    if src.startswith(("http://", "https://")):
        with urllib.request.urlopen(src, timeout=10) as response:  # noqa: S310 - only http(s), checked above
            raw = response.read()
    else:
        raw = Path(src).read_bytes()
    data = to_bin(Image.open(io.BytesIO(raw)))
    Path(out).write_bytes(data)
    print(f"{out}: {len(data)} 字节")


if __name__ == "__main__":
    main()
