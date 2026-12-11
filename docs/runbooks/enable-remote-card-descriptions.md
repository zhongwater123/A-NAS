# 内测期间把卡片描述交给外部接口

状态：draft；只用于实验 NAS 上的剪辑中心内测（[#648](https://github.com/zhongwater123/A-NAS/issues/648)），待执行
更新时间：2026-12-08

## 目的

实验 NAS 本机给一张卡片写描述平均要 74 秒，30 分钟素材要几个小时。内测期间改由一个 OpenAI 兼容的外部接口写描述（#648 的实测：每张约 7 秒）。

成功结果：AI Worker 的日志写明卡片描述交给了哪台主机，相册给新素材写描述明显变快；读照片里的文字、向量、人脸等其他 AI 工作仍在本机。

**这是临时改动，不是产品功能**：
- 关键帧会发到设备外，AI Worker 要联网，与 [ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)“本地 AI 不联网”相反；
- 代码里的开关（`ai/anas_ai/providers.py` 的 `RemoteDescriber`、`ai/anas_ai/worker.py` 的 `remote_describer`）由一个提交加入，`videocut-center` 合进 `main` 之前整笔回退，本手册随它删除；[#952](https://github.com/zhongwater123/A-NAS/issues/952) P0-8 为它加的 `info` 字段 `describeModel`、`describeMemoryBytes` 与相册的 `EmbedderInfo.Describer` 届时一并回退或另行评审；
- 软件包里的 `anas-ai.service` 不变，仍不联网，系统测试照常检查。联网、接口地址与密钥只写在这台设备的两个文件里。

## 前提与风险

- **权限**：NAS 上的 root。
- **测试者同意**：测试者视频的关键帧会发到外部接口。开始前告诉测试者并征得同意，测试结束后按“回滚”关掉，并请接口方删除记录（#648）。
- **版本**：设备上装的版本包含加入开关的提交。看日志确认：没有这个提交时，第 4 步之后日志里不会出现 `cards are described`。
- **接口**：接口地址（使用接口方提供的完整 HTTPS 请求 URL。路径以接口方实际配置为准，例如 `https://主机/v1/chat/completions`。如果根地址返回 `405`，向接口方核对路径。`http://` 只认本机）、模型名与密钥由接口方提供，不写进仓库、issue 或聊天记录。接口要接受 JSON Schema 的 `response_format`、`repetition_penalty` 与 base64 图片，并在流式回答末尾给出 `usage`（vLLM 都支持）。接口的上下文不小于 8192 个 token（vLLM 的 `--max-model-len`），向接口方确认：AI Worker 按本机的 8192 决定一张卡片带几帧，接口放不下时回“超长”的 400，那张卡片就记为失败、不再重试，第 1 步只带一张图的探测测不出来。
- **不需要本机读文字模型**：外部接口写描述时，AI Worker 不为描述启动 llama-server，相册也只按 AI Worker 自身的内存问准入，不再为读文字模型（约 3.5 GiB）预留（#952 P0-8）。本机没装读文字模型、或用替身（`--fake-reader`）时，开关同样生效。读照片里的文字仍要本机读文字模型。
- **描述的身份**：外部接口写的描述记在 `remote:<模型名>@<接口主机>` 名下，不再记在本机读文字模型名下。所以打开开关后，仍被授权引用的视频里已有的描述会由接口重写一遍；关掉开关后，本机有读文字模型时这些描述自动回到本机重写。内测数据可以丢弃，不处理。
- **服务影响**：第 4 步停掉 AI Worker，正在做的相册 AI 工作中断，下一次请求时自动重启并接着做。
- **停止条件**：
  - 第 1 步连不上接口：停下，先解决网络，不要放开 AI Worker 的联网；
  - 第 5 步日志里是 `cards are described here`：按日志写的原因改第 2 步的文件。

## 步骤

1. **确认这台 NAS 连得上接口，且接口按描述请求的样子回答**（以普通账号即可）。探测请求和真正的描述请求一样：带一张图、JSON Schema 的 `response_format`、`repetition_penalty`、`chat_template_kwargs`，流式回答：
   ```bash
   read -rp 'URL: ' URL; read -rp 'Model: ' MODEL; read -rsp 'Key: ' KEY; echo
   MODEL="$MODEL" /usr/lib/a-nas/ai/runtime/bin/python -c '
   import base64, io, json, os
   from PIL import Image
   picture = io.BytesIO(); Image.new("RGB", (512, 288), "gray").save(picture, "JPEG")
   image = "data:image/jpeg;base64," + base64.b64encode(picture.getvalue()).decode()
   schema = {"type": "object", "properties": {"color": {"type": "string"}}, "required": ["color"]}
   print(json.dumps({"model": os.environ["MODEL"], "max_tokens": 50, "temperature": 0.2, "repetition_penalty": 1.1,
       "stream": True, "stream_options": {"include_usage": True}, "chat_template_kwargs": {"enable_thinking": False},
       "response_format": {"type": "json_schema", "json_schema": {"name": "answer", "schema": schema}},
       "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": image}},
                                                  {"type": "text", "text": "图里是什么颜色？"}]}]}))' > /tmp/describe-probe.json
   curl -sS -w '\nHTTP %{http_code}\n' --connect-timeout 10 --max-time 60 \
     -H @<(printf 'Authorization: Bearer %s\n' "$KEY") -H 'Content-Type: application/json' \
     --data-binary @/tmp/describe-probe.json "$URL"
   unset KEY; rm /tmp/describe-probe.json
   ```
   - 密钥经 `printf`（shell 内建命令）写进只有 curl 读的管道，不出现在任何进程的命令行里，别的账号用 `ps` 看不到。
   - 按提示依次输入地址、模型名和密钥。先单独完成探测，确认输出后再开始第 2 步。
   - 预期：最后一行 `HTTP 200`；前面是几十行 `data: {...}` 的流，各行 `content` 拼起来是 `{"color": ...}` 这样的 JSON，倒数几行里有 `"usage"` 与 `prompt_tokens`，最后是 `data: [DONE]`。
   - 完成标准：如上。连不上、60 秒内没有回答（curl 报超时）、`401`，或回答 `4xx` 说不支持图片、`response_format`、`chat_template_kwargs`、`repetition_penalty` 时停下：AI Worker 遇到这些会一直等接口修好，卡片不会有描述。
2. **root：写接口地址、模型名与密钥**，只有 root 能读：
   ```bash
   read -rp 'URL: ' URL; read -rp 'Model: ' MODEL; read -rsp 'Key: ' KEY; echo
   (umask 077; printf 'ANAS_AI_DESCRIBE_URL=%s\nANAS_AI_DESCRIBE_MODEL=%s\nANAS_AI_DESCRIBE_KEY=%s\n' "$URL" "$MODEL" "$KEY" \
     > /etc/a-nas/describe-remote.env)
   unset KEY
   stat -c '%U %a' /etc/a-nas/describe-remote.env
   ```
   - 预期：`root 600`。
   - 接口用公司内部的证书时，再加一行 `SSL_CERT_FILE=<证书文件>`，证书文件要放在 AI Worker 读得到的位置（例如 `/etc/ssl/certs/` 下）。
3. **root：放开 AI Worker 的联网**，只用一个 drop-in：
   ```bash
   install -d -m 0755 /etc/systemd/system/anas-ai.service.d
   printf '%s\n' '[Service]' \
     '# 内测临时（#648）：卡片描述交给外部接口；内测结束即删' \
     'PrivateNetwork=false' 'RestrictAddressFamilies=' 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6' \
     'EnvironmentFile=/etc/a-nas/describe-remote.env' \
     > /etc/systemd/system/anas-ai.service.d/describe-remote.conf
   systemctl daemon-reload
   systemctl show anas-ai.service -p PrivateNetwork -p RestrictAddressFamilies
   ```
   - 预期：`PrivateNetwork=no`，`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`。
4. **root：让 AI Worker 带着新设置重启，并让相册重新问它**：
   ```bash
   systemctl stop anas-ai.service
   systemctl restart anas-photos.service
   systemctl is-active anas-ai.socket anas-photos.service
   ```
   - 预期：两行都是 `active`，下一次相册请求时 AI Worker 自动启动。
   - 相册记着上次是谁写的描述，没有新任务时不再问 AI Worker；只停 AI Worker 的话，相册察觉不到写描述的换了（[#953](https://github.com/zhongwater123/A-NAS/pull/953) 评审）。重启相册会断开正在用相册的连接，挑没人用的时候做。
5. **看 AI Worker 用了哪种方式**：在剪辑中心用一段新视频建项目，等相册开始写描述后：
   ```bash
   journalctl -u anas-ai.service --since '-30 min' -o cat | grep -E 'cards are described|card describer'
   ```
   - 预期：`cards are described by <接口主机>, off this device (#648)` 与 `describing cards with remote:<模型名>@<接口主机>`。接口忙时会有 `the card describer answered 429 ...; asking again in 5 s`，属正常。
   - 完成标准：有上面这一行，且没有 `cards are described here`。

## 验证

- `journalctl -u anas-ai.service -o cat | grep 'key frames described by'` 每行末尾是这张卡片的耗时（`in 7.2 s`），明显短于本机的 74 秒一张。
- 相册里读照片文字仍在本机：`journalctl -u anas-ai.service -o cat | grep 'reading text with'` 照常出现。
- `a-nas-check` 没有 `FAIL`。

## 回滚或恢复

内测结束、或任何一步不符合预期时，以 root：

```bash
rm /etc/systemd/system/anas-ai.service.d/describe-remote.conf /etc/a-nas/describe-remote.env
systemctl daemon-reload
systemctl stop anas-ai.service
systemctl restart anas-photos.service
systemctl show anas-ai.service -p PrivateNetwork
```

- 预期：`PrivateNetwork=yes`；之后的卡片描述回到本机，接口写过的描述由本机读文字模型重写。不重启相册的话，它察觉不到写描述的换了，这些描述会一直留在接口名下。
- 请接口方删除内测期间的请求记录。

## 关联

- Issue：[#648 剪辑中心内测的交付方式](https://github.com/zhongwater123/A-NAS/issues/648)
- ADR：[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)
- 代码：`ai/anas_ai/providers.py` 的 `RemoteDescriber`，`ai/anas_ai/worker.py` 的 `remote_describer`，`internal/photos/montagedescribe.go` 的 `montageDescribe`；测试 `ai/tests/test_describe_remote.py`、`internal/photos/montagedescribe_test.go` 的 `TestCardsDescribedOffTheDevice*`
- Issue：[#952](https://github.com/zhongwater123/A-NAS/issues/952) P0-7、P0-8
- 验收：[部署并验收 Venus 剪辑中心](demo-videocut-center.md)
