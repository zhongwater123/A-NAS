<#
在这台 Windows 开发机上编译、烧录固件。

为什么要这个脚本：Windows 上仓库路径常带中文。ESP-IDF 5.4 在中文路径下编不过，2026-11-17 实测有两处：
  1. 它的 Python 脚本在中文 Windows 上默认按 GBK 读 UTF-8 文件，报 UnicodeDecodeError。开 PYTHONUTF8=1 能解决。
  2. 编译器 GCC 14 本身不认中文路径，报 "filesystem error: Cannot convert character sequence"。
     用 subst 映射盘符也不行：idf.py 会把路径还原成真实路径。
所以源码照旧放在仓库的 firmware\eink-screen\<项目> 里，编译前先同步到纯英文的 D:\eink-tools\build\<项目>，再在那里编译。
那个目录是一次性的，不进仓库；改代码只改仓库里的。

用法（在 PowerShell 里）：
  .\firmware\eink-screen\tools\idf.ps1 <项目目录名> <idf.py 参数...>
例如：
  .\firmware\eink-screen\tools\idf.ps1 device set-target esp32s3
  .\firmware\eink-screen\tools\idf.ps1 device build
  .\firmware\eink-screen\tools\idf.ps1 device -p COM5 flash monitor
  .\firmware\eink-screen\tools\idf.ps1 device-partial build    # 局刷测试版：源码还是 device，在 D:\eink-tools\build\device-partial 里编，打开 EINK_PARTIAL
#>
# 不用 param()：具名参数 -Project 会把 idf.py 的 -p（串口）当成它的缩写吃掉
if ($args.Count -lt 1) { throw "用法：idf.ps1 <项目目录名> <idf.py 参数...>" }
$Project = $args[0]
$IdfArgs = @($args | Select-Object -Skip 1)
$Dst = Join-Path 'D:\eink-tools\build' $Project
if ($Project -eq 'device-partial') {
    $Project = 'device'
    $IdfArgs = @('-DEINK_PARTIAL=1') + $IdfArgs   # 见 device\CMakeLists.txt
}
$Src = Join-Path (Split-Path -Parent $PSScriptRoot) $Project
if (-not (Test-Path $Src)) { throw "没有这个项目目录：$Src" }

# ESP-IDF 5.4.4 装在 C:\Espressif（离线安装包，见 firmware\eink-screen\README.md）
$env:PYTHONUTF8 = '1'
$env:IDF_TOOLS_PATH = 'C:\Espressif'
$env:IDF_PATH = 'C:\Espressif\frameworks\esp-idf-v5.4.4'
# export.ps1 用 PATH 上的第一个 python 找虚拟环境，所以让 ESP-IDF 自带的 3.11 排在系统 Python 前面
$env:PATH = 'C:\Espressif\tools\idf-python\3.11.2;C:\Espressif\tools\idf-git\2.44.0\cmd;' + $env:PATH
. "$env:IDF_PATH\export.ps1" *> $null     # 它往 stderr 打进度，所以这之前不能设 ErrorActionPreference=Stop
$ErrorActionPreference = 'Stop'

# 同步源码：镜像复制，不带 build、managed_components（这两个在英文目录里各自生成）
New-Item -ItemType Directory -Force $Dst | Out-Null
robocopy $Src $Dst /MIR /XD build managed_components /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "同步源码失败（robocopy 退出码 $LASTEXITCODE）" }

$ErrorActionPreference = 'Continue'   # idf.py 往 stderr 打进度和错误，Stop 会在第一行就把它掐断
Push-Location $Dst
try {
    # 明确用 ESP-IDF 的虚拟环境里的 python。同一个 PowerShell 里第二次调用本脚本时，
    # 前面那行 PATH 会把不带依赖的 3.11 排到虚拟环境前面，直接写 python 会报 No module named 'click'
    & "$env:IDF_PYTHON_ENV_PATH\Scripts\python.exe" "$env:IDF_PATH\tools\idf.py" @IdfArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
