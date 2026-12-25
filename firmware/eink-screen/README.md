# 墨水屏固件

墨水屏是挂在家里各处的电池小屏：平时整机关电，到点由时钟芯片叫醒，连 Wi-Fi 问 NAS 该显示什么，要换就拉图全刷，再关电。NAS 一侧的行为见[墨水屏规格](../../docs/specs/eink-screens.md)与[第二批规格](../../docs/specs/eink-screens-second-batch.md)，设备接口的样例两边共用（[`internal/eink/testdata/device/`](../../internal/eink/testdata/device/README.md)）。

这里是屏上跑的固件（ESP-IDF 5.4.4，C）以及写配置与抓日志的工具。编译好的烧写文件不进 Git，作为 GitHub Release 的附件发布；这里只记烧写地址和 SHA-256。

## 硬件

微雪 ESP32-S3-ePaper-3.97：ESP32-S3（16 MB Flash）、3.97 寸 800×480 黑白墨水屏（SSD1677）、AXP2101 电源芯片带锂电池、PCF85063 时钟芯片、SHTC3 温湿度。

- **只能连 2.4 GHz Wi-Fi**，连不了 5 GHz：芯片本身没有 5 GHz 射频，改固件也加不出来。
- 只支持“Wi-Fi 名称 + 密码”（WPA2 个人），不支持每人用工号登录的企业认证（802.1X），也过不了网页登录。
- 按键：**轻点 PWR** 立刻醒来问一次（NAS 收到 `force=手动`），没问到就马上贴上“停止更新”底条，一看就知道没更新上；**开机后按住 PWR 约 2 秒**是“收起”：贴上底条、不再自己醒，再轻点一次恢复，一直按到屏刷完也没事；按住约 10 秒是电源芯片的强制关机；**按住 BOOT 再按一下 PWR** 进下载模式（烧写、写配置、读 MAC 都要在这个模式下）。

## 目录

| 路径 | 内容 |
|---|---|
| `device/` | ESP-IDF 工程：`main/` 是醒来流程与联网，`components/` 是屏幕、电源芯片、时钟芯片与温湿度的驱动（上游代码与许可见各自的 `VENDOR.md`） |
| `tests/native/` | 在电脑上跑的单元测试：协议、HTTP、Wi-Fi 快连、醒来判断、图槽，以及与 NAS 共用的样例；`decoder_fuzz.c` 是 nvs 小状态和图槽两个二进制解码的 fuzz 测试 |
| `tools/` | `provision.py` 写配置，`serial_log.py` 抓串口日志，`idf.ps1` Windows 上编译，`fetch-cjson.sh` 下载测试用的 cJSON，`test_*.py` 测试 |

## 当前版本：0.2.16-s3

烧写文件在 Release [`eink-fw-0.2.16`](https://github.com/zhongwater123/A-NAS/releases/tag/eink-fw-0.2.16) 的附件里。下载后按下表核对 SHA-256（以仓库里的这张表为准，不以 Release 页面为准）：

| 文件 | 烧到 | SHA-256 |
|---|---|---|
| `bootloader.bin` | `0x0` | `0def83cbc44d1125c5214f78644fc7bb0791c6ae777b580cf9c3e829a624e60c` |
| `partition-table.bin` | `0x8000` | `b7af52e8767ce0aefe647772cb470d291b52c47a738653d40654ce126465444b` |
| `ota_data_initial.bin` | `0xf000` | `7d2c7ac4888bfd75cd5f56e8d61f69595121183afc81556c876732fd3782c62f` |
| `eink_device.bin` | `0x20000` | `0b085028fc0324890990e38965e3c242efece5608ef496f37f29bdd0c6eadcd4` |

用下面“编译”一节的命令（ESP-IDF v5.4.4 正式发布包、可复现构建）在两个全新目录各编一次，四个文件的 SHA-256 都和上表一致。

各版本做了什么：

- 0.2.5：改走 A-NAS 的设备接口 `/api/v1/eink/next`，图和底条按回答里的地址拉。
- 0.2.6：服务端地址可以是 `https://`，用 ESP-IDF 自带的公共根证书包校验证书（热点只给 HTTPS）；绝不跳过校验，令牌在请求头里。
- 0.2.10：连上 Wi-Fi 后先 ping 热点，时通时断就等到通了再问，最多等到这次醒来的第 12 秒左右（[调查](../../docs/investigations/2026-12-07-eink-screen-misses-the-nas-over-the-hotspot.md)）。
- 0.2.11：任务看门狗从 12 秒放宽到 30 秒，慢的 HTTPS 请求不再被看门狗重启。
- 0.2.12：问 NAS、拉图、拉底条连不上或超时，就换一个新连接再问一次（时间够才问：第一次只给 6 秒，至少留 3.5 秒给第二次）。
- 0.2.13：刷屏前先记“屏上不确定”（dirty=1），新图存好才清掉。刷到一半断电时，下次带 dirty=1 去问，NAS 让它全刷，不会因为编号没变把刷坏的屏留着。以前只有局刷版这样做。
- 0.2.14：轻点 PWR 就开机（电源芯片的开机键时长从 1 秒改为 128 ms），以前要按满 1 秒，轻点像没按。
- 0.2.15：有人按了 PWR 却没问到，这次就贴底条，不用等满 60 分钟；强制关机从 6 秒改为 10 秒（电源芯片最长一档），按住收起时一直按到底条刷完也不会被切电；收尾时不再被 27 秒上限多记一次失败；`provision.py` 写完配置后看板子第一次来问，用一句话说成没成、哪里不对。
- 0.2.16：只改编译方式，打开可复现构建（`CONFIG_APP_REPRODUCIBLE_BUILD`），用 ESP-IDF v5.4.4 正式发布包编；行为和 0.2.15 相同。

## 醒来做什么

1. 时钟芯片的闹钟到点，或者有人按 PWR：电源芯片开机。
2. 连 Wi-Fi：先用上次记住的信道和路由器快连，3 秒没连上就扫全部信道，最多 10 秒。
3. 先 ping 网关（热点不给网关就 ping DNS 服务器）确认真的通了，再问 `GET <服务端>/api/v1/eink/next`，带上电量、固件版本、信号、温湿度、最近几次醒来等上报字段。
4. 要换画面就拉整屏图，每次都拉底条；全刷，图和底条存进 Flash 的图槽。
5. 用回答里的 `server_time` 校时钟，按 `next_at` 定闹钟，整机关电。整次醒来最多 27 秒，到点不管卡在哪都收尾关电。
6. 失败时屏幕不动，按退避表定下次：第一次失败后第 5、15、30、60 分钟各试一次，之后每小时一次。**连续失败满 60 分钟**才贴“停止更新 · 画面停在 …”底条，偶尔失败一两次屏上看不出来；有人按了 PWR 却没问到，这次就贴。恢复后 NAS 会让它全刷擦掉底条。

## 分区

16 MB Flash：`nvs`（`0x9000`，Wi-Fi 名称、密码、服务端地址、令牌四项）、`otadata`、两个 4 MB 应用分区（`0x20000`、`0x420000`），以及 `screen` 数据分区（两个整屏图槽 + 四个底条槽，轮换写，写到一半断电也能读出上一份）。

## 烧写

用 esptool（ESP-IDF 自带，或 `pip install esptool`）。板子插 USB，**按住 BOOT 再按一下 PWR** 进下载模式，屏不会刷新；Windows 上出现一个 USB 串行设备（如 `COM5`），macOS 上是 `/dev/cu.usbmodem…`。

先把四个文件下载到一个空目录，并核对 SHA-256（`gh` 要登录过；也可以在 Release 页面上逐个下载）：

```bash
mkdir eink-fw-0.2.16 && cd eink-fw-0.2.16
gh release download eink-fw-0.2.16 --repo zhongwater123/A-NAS
sha256sum -c - <<'EOF'
0def83cbc44d1125c5214f78644fc7bb0791c6ae777b580cf9c3e829a624e60c  bootloader.bin
b7af52e8767ce0aefe647772cb470d291b52c47a738653d40654ce126465444b  partition-table.bin
7d2c7ac4888bfd75cd5f56e8d61f69595121183afc81556c876732fd3782c62f  ota_data_initial.bin
0b085028fc0324890990e38965e3c242efece5608ef496f37f29bdd0c6eadcd4  eink_device.bin
EOF
```

- **新板子，或者换了分区表**：四个文件一起烧（在上面的目录里）。

  ```bash
  python -m esptool --chip esp32s3 -p <串口> --after no_reset write_flash --flash_mode dio --flash_size 16MB --flash_freq 80m \
    0x0 bootloader.bin 0x8000 partition-table.bin 0xf000 ota_data_initial.bin 0x20000 eink_device.bin
  ```

- **只升级固件**：只烧 `0x20000 eink_device.bin`，不擦整片，nvs 里的配置还在。

烧完板子还停在下载模式，接着写配置就行；不写配置时，用下面“退出下载模式”的命令让它开机。

## 写配置

固件只读 nvs 里 `cfg` 命名空间的四项。在下载模式下运行（这个 Python 要装 `esptool` 和 `esp-idf-nvs-partition-gen`，ESP-IDF 的虚拟环境里都有）：

```bash
python -I firmware/eink-screen/tools/provision.py <串口>              # 写完看第一次来问
python -I firmware/eink-screen/tools/provision.py <串口> --no-watch   # 只写，不看
```

串口必须写明，脚本不猜默认值，免得写到别的设备上。按提示输入四项，密码和令牌输入时不显示、不存盘：

| 项 | 填什么 |
|---|---|
| Wi-Fi 名称、密码 | 屏要连的 2.4 GHz 网络 |
| 服务端地址 | 局域网入口写 `http://<NAS 地址>`；走 NAS 的手机直连热点写热点页给的 `https://<热点域名>[:端口]`，**不能写 IP**（热点里的 DNS 只解析这个域名，证书也按域名核对）。末尾不加 `/` |
| 令牌 | NAS「设置 → 墨水屏 → 添加墨水屏」给的 52 个字符，**只显示一次** |

- 四项每次都要重输：换 Wi-Fi 也要把令牌再输一遍。令牌只认屏、不认网络，换网络后旧令牌照样能用；找不到了就在设置页重新添加一块屏拿新令牌，再把旧的那条移除。
- 令牌不要截图、不要发给别人，日志里也不打印 Wi-Fi 名称、密码和令牌。
- Wi-Fi 密码和令牌是明文存在 nvs 里的（还没做 nvs 加密、Flash 加密和 Secure Boot），拿到屏的人插上 USB 就能读出来。**屏丢了，马上在 NAS「设置 → 墨水屏」移除这块屏**，令牌随即作废；Wi-Fi 密码也考虑换掉。
- 写完脚本用看门狗复位让板子开机（普通复位会停在下载模式，见下一节），再读串口看第一次来问，最多 60 秒，用一句话说结果：成功，或者令牌不对、地址带了路径、证书域名不对、连不到地址、没连上 Wi-Fi（带原因）。日志里没有密码和令牌。没装 pyserial 时只提示去设置页看。

## 退出下载模式

刚烧完或写完配置时，板子可能仍在下载模式：串口在，但一行日志都没有。`--after hard_reset` 经 USB 复位后实测仍会回到下载模式；用看门狗复位能正常开机：

```bash
python -m esptool --chip esp32s3 -p <串口> --after watchdog_reset chip_id
```

## 联网的前提

屏能用的网络要同时满足：2.4 GHz、Wi-Fi 名称 + 密码、不要网页登录、连上后能访问 NAS 的 80 端口（局域网入口）或热点的 HTTPS 端口。

- **公司或学校的网络**：请 IT 按屏的 **MAC 地址**设免认证（IP 由路由器分配、会变，按 IP 放行过几天就失效）。读 MAC 只读不写，在下载模式下：`python -m esptool --chip esp32s3 -p <串口> --after no_reset read_mac`。同时问清有没有 2.4 GHz、连上的设备能不能访问内网别的机器。
- **只有 5 GHz 的网络**：屏会在日志里报“找不到这个热点（原因 201）”。请 IT 开 2.4 GHz，或者买一台支持“无线中继 / WISP”的小路由器，用 5 GHz 连上级网络、再放一个 2.4 GHz 给屏。
- **接屏之前先用电脑或手机连同一个 Wi-Fi 预检**：`http://<NAS 地址>/healthz` 应返回 `{"status":"ok"}`；`/api/v1/eink/next`（不带令牌）应是 `401`、正文有 `authentication_required`。`403` 说明 NAS 把这个网络当成了互联网入口，`404` 说明 NAS 的版本里还没有墨水屏。
- **NAS 的手机直连热点**能用（固件 0.2.6 起），但时通时断：12-07 至 12-08 约两成醒来问不到，见[调查](../../docs/investigations/2026-12-07-eink-screen-misses-the-nas-over-the-hotspot.md)。适合验收，长期挂屏用家里的路由器。NAS 重启后热点是关的，要管理员在「设置 → 网络」重新打开。
- 固件的“固定 IP”开关（menuconfig →“墨水屏”）默认关着；走热点时必须关着，才能用热点 DHCP 给的 DNS。

## 看日志

日志走芯片自带的 USB 串口。屏每次醒来几秒到二十几秒，关电后串口就消失，所以用会自动重连的脚本抓：

```bash
python -I firmware/eink-screen/tools/serial_log.py <串口> <秒数> <日志文件> --reconnect --quiet
```

- 同一时间只有一个程序能占着串口：烧写或写配置之前先停掉抓日志，否则 esptool 报“拒绝访问 / port is busy”。
- 重连时可能漏掉开头几行，不能凭缺行判断是怎么醒的；“最近几次醒来”一行常在 USB 连上之前就打印了。
- 原始日志里有局域网地址和信号，不提交；要附在 issue 里先去掉地址。

常见的几行：

| 日志 | 意思 |
|---|---|
| `Wi-Fi 连上了：1902 ms，信号 -56 dBm（快连）` | 按上次的信道和路由器直接连上 |
| `按上次的信道和路由器 3 秒没连上…改成全信道扫描` | 路由器或热点换过（重启、换信道） |
| `10 秒内没连上 Wi-Fi，最后一次断开原因 201` | 找不到这个网络：名字不对，或者它只有 5 GHz |
| `ping 热点 1/4…时通时断` | 连上了但还不通，接着等 |
| `问服务端：6005 ms 没问到…换个连接再问一次` | 0.2.12 的再问一次 |
| `问服务端失败：-1` / `401` / `403` | 连不上或超时 / 令牌不对 / 走的不是局域网入口 |
| `服务端（2718 ms）：none 内容没变` | 正常，不用刷 |

## 编译

ESP-IDF v5.4.4，目标 `esp32s3`。版本号在 `device/CMakeLists.txt`，上报给 NAS 的 `fw` 就是它；每次改动加一个版本号。`device/sdkconfig.defaults` 打开了可复现构建（`CONFIG_APP_REPRODUCIBLE_BUILD`）：镜像里不写编译时间，源码和工具的路径换成固定前缀，同一份源码、同一个工具链在哪个目录编都得到同样的文件。

**发布用的编译**：在 Linux（Windows 上用 WSL）装 ESP-IDF v5.4.4 的正式发布包 `esp-idf-v5.4.4.zip`（1988234779 字节，SHA-256 `906eeceaa7fe3a5eb7478ef6bf16f5640dabd64766d55bfe57d5ff36ce04f1dd`，在 [GitHub Release](https://github.com/espressif/esp-idf/releases/tag/v5.4.4)，国内可从 `https://dl.espressif.cn/github_assets/espressif/esp-idf/releases/download/v5.4.4/esp-idf-v5.4.4.zip` 下载）。工具链版本由它的 `tools/tools.json` 钉住，`install.sh` 按这个表装。然后从干净检出把 `device/` 复制到一个全新目录再编：

```bash
# 装一次（国内下载慢时先 export IDF_GITHUB_ASSETS=dl.espressif.cn/github_assets）
unzip -q esp-idf-v5.4.4.zip -d ~/esp && ~/esp/esp-idf-v5.4.4/install.sh esp32s3
. ~/esp/esp-idf-v5.4.4/export.sh
# 每次发布：在全新目录编
out=$(mktemp -d) && git archive HEAD firmware/eink-screen/device | tar -x -C "$out"
idf.py -C "$out/firmware/eink-screen/device" build
cd "$out/firmware/eink-screen/device/build"
sha256sum bootloader/bootloader.bin partition_table/partition-table.bin ota_data_initial.bin eink_device.bin
```

0.2.16 用的工具链是 v5.4.4 的 `tools/tools.json` 钉住的 `xtensa-esp-elf` esp-14.2.0_20260121（GCC 14.2.0）；编出的应用描述里版本串是 `v5.4.4`，编译时间和日期为空。换一个全新目录再编一次，两次的 SHA-256 应该和“当前版本”的表一致。发布：新建 Release（标签 `eink-fw-<版本>`），四个文件作为附件上传，再更新上面的表和下载命令里的标签。**烧写文件不提交进 Git。**

改代码时的日常编译：

- **Linux、macOS**：`idf.py -C firmware/eink-screen/device build`（路径里不能有中文），用上面装好的 ESP-IDF 就行。
- **Windows**：ESP-IDF 5.4 在中文路径下编不过（Python 按 GBK 读、GCC 不认中文路径），用 `.\firmware\eink-screen\tools\idf.ps1 device build`：先把源码同步到纯英文的 `D:\eink-tools\build\device` 再编，改代码只改仓库里的。本机装的 IDF 版本串可能带 `-dirty`（Windows 检出的文件权限位），编出的 SHA-256 和发布的不同，只用来调试。
- 局刷测试版（`-DEINK_PARTIAL=1`，版本号 `-s4p`）和 USB 调试版（`-DEINK_USB_BENCH=1`）见 `device/CMakeLists.txt` 与 `device/main/Kconfig.projbuild`。

## 测试

在电脑上编译真实的协议、HTTP、Wi-Fi 与醒来判断代码，配上桩函数和 UBSan 跑，不需要板子和凭据。这些测试都在 `make check` 里，CI 每次都跑：

- `make firmware-test`：C 代码的本机测试（`tools/test_network_native.py`）。要 C 编译器和 cJSON；`tools/fetch-cjson.sh` 按 ESP-IDF v5.4.4 钉住的提交下载 `cJSON.c`、`cJSON.h`，核对 SHA-256 后放在 `build/cjson/<提交>/`，不用装 ESP-IDF。
- `make ops-check` 里的 `unittest discover -s firmware/eink-screen/tools`：写配置和抓日志两个工具的测试，不需要 pyserial；`make ai-lint` 用 ruff 查 `tools/`。

Windows 上在 WSL 里跑。单独跑某一项：

```bash
CJSON_DIR="$(firmware/eink-screen/tools/fetch-cjson.sh)" python3 firmware/eink-screen/tools/test_network_native.py
python3 -I firmware/eink-screen/tools/test_provision_input.py
python3 -I firmware/eink-screen/tools/test_serial_capture.py
```

`test_network_native.py` 也读 NAS 一侧的共用样例（`internal/eink/testdata/device/`）：NAS 改了设备接口的样例、固件读不懂时，`make check` 会在固件这一步报错。

nvs 小状态（`wl_state_unpack`）和 Flash 图槽（`ss_load`）是手写的二进制解码，`tests/native/decoder_fuzz.c` 给它们做 fuzz 测试：按输入里的开关位把版本、标记、长度、校验码改对，让变异过的数据过得了校验、走到读字段那一步，每份输入都和一个独立写的判断对照。`test_network_native.py` 用固定种子跑 34 万份，带 AddressSanitizer 和 UBSan。同一个文件也是 libFuzzer 入口，想跑久一点（要 clang）：

```bash
cd firmware/eink-screen
clang -DEINK_LIBFUZZER -fsanitize=fuzzer,address,undefined -Idevice/main   tests/native/decoder_fuzz.c device/main/wake_logic.c device/main/slot_store.c -o /tmp/decoder-fuzz
/tmp/decoder-fuzz -max_total_time=600
```
