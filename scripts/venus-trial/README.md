# Venus 剪辑单管理员试用

在 Linux x86_64 上将本目录和配套 API 改动放在同一份 videocut-center-v2 源码中。Web 桌面用模拟主机，实际运行导入、分析、规划、精修和 FFmpeg 导出。普通 VNAS 对话、设备管理、家庭多用户及正式包升级不在此环境中。设备验收另见[部署手册](../../docs/runbooks/demo-videocut-center.md)。

## 边界

- 仅用全新私有目录、专用测试账号和管理员主动提交的授权素材。只在信任的开发主机上运行。同一宿主账号能接触密钥文件与加密所用的本地密钥。勿共享账号、导出整个目录或将它放入 Git。
- 视觉进程用本地 EmbeddingGemma 计算向量，将镜头关键帧送到已授权的 HTTPS 识别服务。规划使用仓库固定的 Hermes 运行时。模型网关持有 DeepSeek 凭据，向官方接口校验并提交 deepseek-flash 文字规划请求，可能计费。只给视觉进程和模型网关挂载各自需要的凭据。
- API、计算、规划和 Hermes 容器关闭外部网络，通过分开的 Unix 套接字通信。不要挂载宿主 Docker 套接字、NAS 数据卷或其他成员的目录。Compose 项目名固定为 `dev-gy-venus-stack`，同机第二份部署需先更换项目名。
- 只在 SSH 转发的本机入口创建管理员和管理密钥。可选内网入口是 HTTP，密码、会话和素材均有明文传输风险，限可信测试网络。不要使用生产密码。

## 准备

使用带 Python 3.13、FFmpeg、socat、curl 和 CA 证书的 Debian 13 镜像，宿主需 Docker Compose、Go、Node、Python 3.13、uv、jq、FFmpeg 和 NumPy。使用绝对路径，私有目录权限为 0700。通过当前 shell 导出下列变量，避免在仓库中保存配置。

| 变量 | 取值 |
| --- | --- |
| TRIAL_ROOT | 本次运行的独立目录 |
| TRIAL_IMAGE | 已验证的只读镜像 ID |
| TRIAL_CONTENT | 本次生成的配乐与检索模型目录 |
| TRIAL_MODEL | 与 deploy/models/embeddinggemma-2-740m.json 匹配的文件 |
| TRIAL_DEPS | 新建视觉依赖目录的路径 |
| TRIAL_DESCRIBE_FILE | 管理员预置的识别服务密钥文件路径，权限 0600 |
| TRIAL_DESCRIBE_URL、TRIAL_DESCRIBE_MODEL | 已获授权的 HTTPS 聊天补全端点和视觉模型名 |

[prepare.sh](hermes/prepare.sh) 按 ai/assistant/runtime.json 校验主机缓存中的运行时。首次准备会安装锁定的 CPU 依赖，还会从 Hugging Face 和 PyPI 获取约 320 MB 的检索资源。原创曲库由 [score.py](content/score.py) 生成，含节拍和波形。检索和曲库脚本只写新目录，下一次更新可指定新的 TRIAL_CATALOG 目录。

```bash
umask 077
dir=scripts/venus-trial
bash "$dir/prepare-vision.sh"
bash "$dir/content/prepare-jd.sh" "$TRIAL_CONTENT"
python3 "$dir/content/score.py" "$TRIAL_CONTENT/catalog"
bash "$dir/stack.sh" prepare
(cd web && npm ci && npm run build)
go build -o "$TRIAL_ROOT/bin/api" ./cmd/anas-api
go build -o "$TRIAL_ROOT/bin/gateway" ./scripts/venus-trial/gateway
bash "$dir/stack.sh" up -d
bash "$dir/stack.sh" ps
```

## 试用和退出

1. 从本机执行 `ssh -NT -L 127.0.0.1:18644:/absolute/trial/access/product.sock host`，替换主机和实际路径。打开本机 18644，初始化管理员，在设置中保存 DeepSeek 官方 Key 并确认通过校验。
2. 体验山野旅行，确认 9 段素材完成分析，出现时间线与配乐波形。调整入点，撤销、重做，导出下载后用 ffprobe 检查时长、画幅及音视频轨道。用本地视频再生成竖屏作品。
3. 若确需内网访问，先完成私有初始化，再导出 TRIAL_HOST 为宿主指定的私网 IPv4，TRIAL_PORT 为已分配空闲端口，执行 `bash "$dir/stack.sh" up -d --no-deps lan`。验证登录页、未登录作品访问限制和密钥写入限制。后续管理命令保留这两项变量。
4. 重建前等待任务结束。更新 Web 后重编 API，更新网关后重编 gateway。使用 `bash "$dir/stack.sh" up -d --force-recreate`，检查密钥状态和已保存作品。回退时恢复上版源码和二进制，保留原独立数据，避免跨数据库版本切换。
5. 试用完毕先在本机设置中清除 DeepSeek 密钥，再执行 `bash "$dir/stack.sh" down`。该命令保留挂载目录。按授权清理本次试用的素材、会话、模型文件和凭据，关闭 SSH 转发。

相关实现见[容器编排](compose.yaml)、[规划进程](hermes/planner.py)、[模型网关测试](gateway/main_test.go)及[内网入口](LAN.Caddyfile)。
