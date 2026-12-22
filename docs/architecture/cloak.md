# 隐形斗篷第一期：法定通道和账本

状态：原型（2026-12-11，分支 `cloak/phase1`）。只给自己家和愿意的同事试用；律师在对外卖之前再找。方案与调研在思想池的《隐形斗篷》《隐形斗篷 · 第 0 步》两份文档，本页只记 A-NAS 里的实现。夜里自动体检（搜查人网站）是第二期，本期不做，代码里没有任何访问查人网站的路径。

## 一句话

家里的 NAS 替每位成员走法定的删除通道：加州成员由 VNAS 一步步带着在 DROP 上自己提交、截图入账、到期提醒；其他州按州法给登记过的数据经纪商写删除信，从成员自己的邮箱发出，收回信、判断真假、记进账本。档案由本人在设置页填，读过同意的原文、勾选了才保存；每封信都由本人在 VNAS 的确认卡片上点过才寄。

## 组成

```text
VNAS 窗口（成员的浏览器）              设置 → 隐形斗篷（成员的浏览器）
   │ 确认卡片（kind: cloak）            │ 邮箱、检查邮箱、档案、账本（只读）
   ▼                                    ▼
产品服务 anas-api
   ├─ internal/assistantapi：把 cloak_* 写工具的审批配成确认卡片（与“提交更改”同一条路）
   ├─ internal/cloakapi：伙伴套接字上的 /cloak/*（按对端 UID 认成员）；/api/v1/cloak/{mailbox,mailbox/check,status,profile,profile/consent,profiles/{id}}（成员会话）
   └─ internal/cloak：档案、通道表、账本、DROP 引导、删除信、发信（SMTP）、收信（IMAP）、回信判定
          │ 数据在 $ANAS_STATE_DIR/cloak/（a-nas 用户，0700）
          ▼ 出网：成员自己的邮箱服务器（SMTP 465/587，IMAP 993）
沙箱里的 Hermes（anas MCP 服务器，ai/assistant/anas_mcp.py）
   └─ cloak_status、cloak_todo、cloak_guide、cloak_brokers（只读）；cloak_send_letters、cloak_send_appeal、
      cloak_record_drop、cloak_review_reply、cloak_withdraw_consent（要确认）。没有建档案的工具
```

- **放在产品服务里**，不新加服务、身份或套接字：沙箱里的 MCP 服务器经已有的伙伴套接字（`/run/anas-assistant-companion/companion.sock`，ADR 0024 决定 3、8）到产品服务，产品服务按对端 UID 认出成员。定时任务与闲时整理的单元没有这个套接字，斗篷工具在那里答“没有连接”。
- Hermes 不上网、不拿邮箱密码，也不经手档案。发信、收信都在产品服务里做。
- 斗篷默认关闭：产品服务的环境里设了 `ANAS_CLOAK_ENABLED=true` 才打开（`cmd/anas-api/cloak.go`）；关着时 `/api/v1/cloak/*` 答 503 `cloak_unavailable`，伙伴套接字上没有 `/cloak/*`，工具答“隐形斗篷没有在这台 NAS 上打开”。

## 数据

都在 `$ANAS_STATE_DIR/cloak/` 下，目录 0700、文件 0600：

| 路径 | 内容 |
|---|---|
| `profiles/<档案>.json` | 一个人的档案：姓名、曾用名、地址史（每段的州、城市、邮编、起止）、电话、邮箱、所在州、是否未成年、属于哪个账号或由哪些监护人代管、同意记录 |
| `ledger/<档案>/events.jsonl` | 只增不改的账本：每次状态变化、发出的信、收到的回信、截图、复核、同意与撤回 |
| `ledger/<档案>/cases.json` | 当前状态：一个档案 × 一个经纪商一行。从 `events.jsonl` 推得出来；缺了或对不上就重算 |
| `evidence/<档案>/<sha256>.<扩展名>` | 证据原件：发出的信与收到的回信（`.eml`）、DROP 状态截图 |
| `mailboxes/<账号>.json` | 成员自己邮箱的 SMTP/IMAP 设置和应用专用密码，只经网页接口写入，接口从不返回密码 |
| `imap/<账号>.json` | 收信进度：`UIDVALIDITY` 和已看过的最大 UID；连着读不了的次数、从何时起、为什么 |

- **按成员隔离**：一个账号只看得到自己的档案和自己代管的孩子的档案。管理员没有例外，接口里没有“看全家”的路径。
- **成年人本人同意**：成年人的档案只能在本人账号的设置页里填（见[档案在设置页填](#档案在设置页填)），同意的原文就在表单里，读过、勾选、保存才算同意，账本记下原文。替别的成年人建档案的路径不存在。
- **孩子由父母代管**：监护人在自己的设置页给孩子填档案，档案记监护人；孩子的删除信以“父母或监护人代为请求”的措辞，从监护人的邮箱发出。
- **这次试用不新建孩子的档案**（`cloak.Options.ChildProfiles` 关着，产品服务不打开它）：档案还没有生日，孩子满 18 岁以后仍归家长管；加州的孩子建了档也走不了 DROP；试用也不请未成年人。新建时设置页和接口都说这个原因（`cloak.NoChildProfiles`，状态里的 `childNote`）；以前建好的孩子档案照旧能看、能改、能寄信，账本都留着。补上生日和满 18 岁的交接之后再打开。
- 撤回同意后，这个档案不再发任何信，账本留着。
- 删除账号时（[删除账号](../specs/account-enable-and-delete.md)第 4 步，`cmd/anas-api/deletion.go` 的 `cloak`）：删掉这个账号自己的档案和只由它代管的孩子的档案，连同账本和证据，以及它的发信邮箱、收信进度和没用掉的确认卡片；孩子还有别的监护人的，档案留给那位监护人。斗篷关着也照样清掉以前留下的文件。斗篷按账号名记，不清的话，以后同名的新账号会看到这些档案。

## 通道表

`internal/cloak/lawpacks/` 原样收了 [remove-your-data](https://github.com/k7cfo/remove-your-data)（Apache-2.0，提交 `81241b45`，2026-12-10）的 20 个州法包、通用包、`schema.json` 和四份信件模板，连同它的 `LICENSE`、`NOTICE`。每份包的出处、`verified_on`、`review_by` 与 `reviewer.legal_review: false` 都原样保留，状态里会显示“未经律师审阅”。选包和渲染照它的 `ryd_laws.py`（`select_pack`、`render_request`）移植成 Go，文件头注明出处：

- 所在州有包、包是 `current`、没过 `review_by`、法律已生效，就用州法措辞；否则退回通用包的自愿请求，并说明原因。纽约没有包，纽约成员走通用包。
- 加州的包标着 `route: drop_first`：先走 DROP。
- 只用“删除”和“退出出售”两项权利（包里的 `DEFAULT_RIGHTS`）。

## 经纪商名单

`internal/cloak/brokers.json`：从加州数据经纪商登记册（CPPA，`registry.csv`，2026-12-11 取，页面标 2026-10-30 更新，SHA-256 `9a465f11…`）挑了 12 家查人网站和大经纪商，只取名称、网站、联系邮箱、隐私页和登记号。没有任何 BADBOOL 派生数据。

登记的是“主要联系邮箱”，不一定收隐私请求。2026-12-14 逐家对照了各家的隐私政策（12 家里 9 家挡住了自动读取，多数靠搜索摘要，没有在美国用浏览器复核），结果写进每家的几个字段：

- `channel`：怎样收删除请求。`email` 的才寄信（7 家）；`form`、`portal`、`phone` 的不寄，在 `cloak_todo` 和设置页的账本里列成“去这家点一下”，带上 `request_url`，账本状态记 `human_task_queued`。斗篷不替人填表。现在是 Mississippi Tornado Alley（FastPeopleSearch 一系）、PeopleFinders、Epsilon 走网页表单，Acxiom、LexisNexis 走隐私门户。
- `email`、`cc`：收件地址按隐私政策改过的有 Intelius、TruthFinder、Whitepages；Intelius 和 Whitepages 还抄送一个法务地址，卡片上看得到抄送，信同时发给两边，抄送地址不收也不耽误正信。
- `request_address_checked`：哪天、怎样核对的。`request_address_verified` 仍然都是 `false`，等有人在浏览器里确认过再改。TruePeopleSearch 没查到收邮件的证据，照样寄，但写明了这封信可能没人看。
- `note`：去之前要知道的事，卡片上和待办里都会说。LexisNexis 换成了 LexisNexis Risk Solutions FL Inc.（登记号 1427，原来误用了 RELX 的 1165），它核实身份可能要生日和社保号或驾照号，填不填由本人决定。

名单载入时检查这几个字段：`email` 的要有地址，`form`、`portal` 的要有 https 的 `request_url`，不认识的 `channel` 不载入。

## 账本

状态机照 Hermes 的可选技能 unbroker（MIT，`optional-skills/security/unbroker/scripts/ledger.py`，本机参照 `0e427d78`）：13 个状态和它的合法转换原样照抄，代码里注明出处。多出的几条边：

- `new → submitted`：本期没有体检，信直接发给登记册里的经纪商，DROP 也是一次提交。unbroker 自己的 `references/legal/drop.md` 要求 DROP 案子 `new → submitted`，它的表里却没有这条边。
- `new → human_task_queued`：DROP 开始后等本人去做身份核实。
- `blocked → awaiting_processing`、`verification_pending`、`human_task_queued`：退信不是经纪商的最后答复。退过信的那家后来从别的地址回信，经核实的照记，分不出真假的进“待复核”，本人判断后照样改状态。
- `blocked → submitted`：退了信的那家，名单上的地址（收件或抄送）换了以后可以重寄，开始新的一轮。名单还是同一个地址就不重寄，寄了也会退；别的案子仍然一家只寄一次。

回信和状态的对应。unbroker 规定“确认删除”只能由复查得出，本期没有复查，所以经纪商说删了只记成结果，不标 `confirmed_removed`：

| 回信 | 状态 | 账本里显示 |
|---|---|---|
| 已删除 | `awaiting_processing` | 已删（经纪商回报） |
| 没有你的数据 | `awaiting_processing` | 没有你的资料 |
| 要点确认链接 | `verification_pending` | 等你点确认链接 |
| 要补材料 | `human_task_queued` | 要补材料 |
| 拒绝 | `human_task_queued` | 拒绝 |
| 退信 | `blocked` | 地址不通（名单换了地址可以重寄） |
| 只是收到回执 | 不变 | 对方已收到 |
| 发出后过了包里的答复期限（通用包按 45 天）还没有可信回信 | 不变 | 没回 |
| 本人记下“点过确认链接” | `awaiting_processing` | 你点过确认链接，等处理 |
| 本人记下“在它的网页提交了”（不收邮件的那几家） | `submitted` | 你在它的网页提交过，等回信 |
| 本人记下“补过材料了” | `submitted` | 你补过材料，等回信 |
| 本人记下“不打算办了”（要写为什么） | 不变 | 你决定不办 |

**本人自己办的事**：斗篷不替人点链接、填表、补材料。本人办了，在设置 → 隐形斗篷那一行点“我办完了”记一笔（`POST /api/v1/cloak/profiles/{id}/done`，事件 `member_done`，说明原样记进账本）；这是本人在自己的会话里说的，不用卡片，VNAS 也没有记这件事的工具。哪一行能记什么看它在等什么：等点链接的能记“点过”，要补材料的能记“补过”，不收邮件的那几家能记“提交了”，拒绝、退信的能记“不办了”；不打算办的也从待办里拿掉。在网页提交的那几家，从提交那一刻起像寄出的信一样收它的回信：在本人的发信邮箱里，按它的域名认（没有信可以引用，只能走“什么都没引用”那一条规则），答复期限按州法包算。

**坏了的行**：账本一行一个事件，追加后 `fsync`；写到一半失败（比如磁盘满了）就把文件截回写之前的长度，不留半行给下一次接上。读的时候，读不出来的行（写了一半的最后一行、内容坏了、超过 1 MB）不连累别的行：原样挪到同目录的 `events.damaged.jsonl`（记下第几行、为什么），其余照常；设置页和 `cloak_status` 在这个人的档案下说“账本里有 N 行读不出来”，不悄悄丢。回信的主题、发件人和 Message-ID 进账本前截到 300 字，发件人写多长都不会撑出读不了的一行。

**回信真假**照 delistd 的思路自己写（它的代码在 `internal/`，没有引用）：只认收件服务器加在最上面的那条 `Authentication-Results`（go-msgauth 的 `authres` 解析），其中 `dmarc=pass`，或 `dkim=pass` 且签名域与发件域对齐，算真的。这条头明确写了 `dmarc=fail` 的，一律进“待复核”，就算它引用了我们那封信的 `Message-ID` 也一样：多复核一次只是本人多看一眼，放过一封伪造的“已删除”，家里人会以为删干净了；用第三方客服系统、DMARC 配置不对的真回信因此会多进几次复核。服务商没有给出 DMARC 判断时（没有这条头、不是服务商写的、`dmarc=none`、`temperror`、`permerror`），回信的 `In-Reply-To`/`References` 引用了我们发出那封信的 `Message-ID` 才算真。都不满足的进“待复核”，不改状态，由本人在卡片上判断。“最上面那条是服务商写的”要靠邮箱设置里填的信任的验证服务器（authserv-id）来认；没填时，那条写的通过不算（可能是发件人自己写的），写的不通过照样进待复核。预设里只有 Gmail 填了 `mx.google.com`：iCloud、Fastmail 查不到公开资料写明这个名字，Yahoo 写的是收件主机名（`atlas….yahoo.com`），随主机而变，三家都空着，回信只靠引用原信认（2026-12-22 查）。分类用简单的关键词规则，不调模型；只看回信人自己写的部分，下面引用的往来不算（`>` 开头的行、“On … wrote:”、Outlook 的 “-----Original Message-----” 或 “From: … Sent:” 之后），退信附上的原信也只用来认 `Message-ID`。

## DROP 引导

- 只给所在州是加州的成年人。步骤、网址和出处写在 `internal/cloak/drop.go`：去 `privacy.ca.gov/drop`、本人过加州的身份核实、填姓名生日邮编、提交、截下状态页、让 VNAS 入账。没有接口，不代交，不替人登录。
- 入账：`cloak_record_drop` 带一张截图（沙箱里的 MCP 服务器以成员身份读个人空间里的文件，产品服务只收字节，存成证据并记 SHA-256）。阶段：开始（`human_task_queued`）、已提交（`submitted`）、看过状态（`awaiting_processing`）。
- 提醒：提交后，按经纪商的处理周期提醒本人回去看状态：2027-01-01 之前 45 天，之后 30 天（AB 883）。开始了 7 天还没提交，也提醒。提醒出现在 `cloak_todo` 和斗篷状态里，本期没有推送。
- 未成年人能不能用 DROP 还没核实，本期不引导。

## 发信与收信

- 发信人就是成员本人：From 是成员自己的地址，经成员自己的邮箱服务器发出（go-smtp，465 隐式 TLS 或 587 STARTTLS，必须加密）。一封信只发给一家经纪商，名单上写了 `cc` 的同时抄送它。带抄送的信退回来时，看退信报告（没有报告就看正文）里失败的是哪个地址：只有抄送地址失败，信已送到，案子不动，回信里记一句；收件地址失败才算退信；两个都没提到的交给本人看。
- 信里只有姓名、所在州和回信地址，不写住址、电话、生日。这是“不把新资料喂给经纪商”的底线：本期没有体检，不知道哪家有你的资料。
- 节流照 delistd：两封之间至少 2 秒，每个邮箱滚动 24 小时最多 450 封；同一档案对同一家，状态到了 `submitted` 及之后就不再发。
- 卡片上写着从哪个邮箱、用什么发件人名字发：确认之后、发出之前邮箱的地址或发件人名字改过，就一封不发，要重新生成卡片。一批信每封发出前都再核对一次同意：发到一半撤回，剩下的不发。
- 服务器收下信之后在 QUIT 时断开，信也算已发出，不重发。
- 先记账、再发信：信的全文先存成证据，账本先记一笔 `letter_sending`（带 Message-ID、期限），再交给邮件服务器；服务器收下记 `letter_accepted`，拒收记 `letter_refused`，账本按没发过算（这家以后还能再寄）。只有 `letter_sending`、没有下文的（服务器收下了但磁盘写不进去，或者产品服务正好停了），账本里显示“可能已寄出”，待办请本人去邮箱的“已发送”里看一眼；它按已发出算：不再寄、照样按 Message-ID 收回信、照样到期提醒。一批信里账本写不进去时，后面的信不寄，结果里分别列出已发出、可能已发出和没发出的。
- 收信（go-imap v2）：只读打开收件箱（`EXAMINE`）、只用 `BODY.PEEK`、不改任何邮件，按 `UIDVALIDITY` + 最大 UID 续取；先只取信头，只下载引用了我们 Message-ID 或来自名单里经纪商域名的回信。产品服务每 10 分钟查一次有在途信件的邮箱。超过 10 MB 的回信不下载（先看 `RFC822.SIZE`），一份档案存下的邮件和截图到了 256 MB 之后回信不再存原件：这两种回信只按信头记一笔，进“待复核”，由本人在自己的邮箱里看过原信再判断。服务器不回话时，一次读收件箱最多十个超时，读到哪里记到哪里，下次接着读。
- 读不了邮箱：登录或读收件箱失败一次，可能只是网络；连着两次（相隔 10 分钟）就在“等你做的事”里说一条：从什么时候起读不了、哪里不对（和“检查”用同样的话），回信因此收不进来，改过邮箱密码的话应用专用密码多半作废了，要重新生成再填。读成功一次、或者本人重新保存发信邮箱，就不再说；产品服务停下打断的读取不算。次数和原因记在 `imap/<账号>.json` 里，和读到哪里放在一起。
- 哪封信算回信：引用了（`In-Reply-To`、`References`，或者正文、退信里写着）我们那封信 Message-ID 的，归那封信。什么都没引用、只是从经纪商的域名来的，要同时满足两条才算：写信时间（`Date`）不早于那封信寄出（允许一分钟误差），而且读起来像是在回隐私请求：分得出是哪种回复，并且提到隐私请求、个人信息、删除或退出请求、“your request”或 CCPA 一类的字眼（`inbox.go` 的 `looksLikeAnAnswer`）。成员是这家经纪商的客户时，它的账单、通讯、账号邮件都不算，不存原件，也不进账本。这样认下来的回信，还要服务商判定 DMARC 通过才改状态，否则进“待复核”。
- 案子有了最后结果（经纪商说已删、说没有你的资料，或者上诉也被拒）就不再为它收信：引用那封信的后续邮件不再记，也不会被当成同一邮箱里寄给同一家的另一封信（比如孩子的）的回信。
- 只连公网地址：邮箱服务器是成员自己填的，产品服务每次连之前核对服务器名解析出的每个地址，这台 NAS、家里的网络和保留网段一律不连，范围和网页搜索单元放行的一样（[`mail.go`](../../internal/cloak/mail.go) 的 `refusePrivate`）。检查邮箱时照实说服务器“指向这台 NAS、家里的网络或保留的网段”。

## 上诉

- 经纪商回信拒绝（`rejected`）后，本人可以让 VNAS 寄上诉信（`cloak_send_appeal`）。只在原信引用了州法、且那个州法有法定上诉时才行：remove-your-data 的包里，加州（只有自动化决策才有上诉，没建模）、犹他和通用包都没有。
- 措辞照 remove-your-data 的 `render_appeal`（`us-state-appeal-v1` 模板）：引用原信的州法、原信的寄出日期（当作收到日期）、上诉的答复期限，有延期的州写上延期。孩子的上诉以监护人名义写。
- 上诉信接在原信的邮件线程里（`In-Reply-To`、`References` 是原信的 Message-ID），内容和原信一样只有姓名、所在州和回信地址。账本里同一个案子回到 `submitted`，到期日按上诉的期限算，显示“已上诉，等回信”。
- 一家只上诉一次。上诉也被拒绝时显示“上诉也被拒绝”，待办提示看回信里怎样向州检察长投诉（多数州法要求经纪商告诉消费者）。

## 设置页

- 设置 → 隐形斗篷（`web/src/settings/CloakSection.tsx`），每个成员都有；设备没开斗篷时侧栏不列这一项。
- 发信邮箱：预设了 Gmail、iCloud、Yahoo、Fastmail 的服务器，其他邮箱自己填。Outlook、Hotmail 的 SMTP/IMAP 现在只收 OAuth，斗篷不支持。密码只经这个表单进设备，保存后不再显示。改设置时密码留空，只在邮箱地址、用户名和服务器（地址、端口、加密方式）都没变时沿用旧密码；换了任何一样都要重新填，旧密码不会发给新的服务器（`mail.go` 的 `sameAccount`）。
- 检查（`POST /api/v1/cloak/mailbox/check`）：登录 SMTP、登录 IMAP 并只读打开收件箱，不寄任何信、不改任何邮件；每台服务器用成员的话说哪里不对（密码不对、连不上、超时、证书不可信）。保存后自动检查一次。同一个成员的检查同时只跑一次，这时再点检查的等它的结果；IMAP 服务器连上后不回话，检查最多等两个超时（默认各 60 秒）。
- 账本（`GET /api/v1/cloak/status`）：每份档案的通道、DROP、每家经纪商的状态和待你做的事；不收邮件的经纪商各占一行，带一个“去这家点一下”的链接，打开它自己的请求页。只读，页面上没有寄信的按钮；接口只给姓名和所在州，不给曾用名、地址、电话、邮箱。“等你做的事”用给成员看的话，不出现工具名；给 VNAS 的那句在 `cloak_todo` 里。
- 往来邮件（`GET /api/v1/cloak/profiles/{id}/mail`、`…/mail/{mailId}`）：这份档案寄出的每封信和收进来的每封回信，新的在前；点开看全文。信是我们写的，从账本里的 `letter` 取；回信从存下的原件里取正文（纯文本优先，没有就把 HTML 去掉标签），最多显示 64 KiB。回信是经纪商写的、不可信：页面只当纯文本显示，不渲染成网页，里面的链接不是链接，并提示确认链接要到自己的邮箱里点。只记了信头的回信（太大或空间满了）说明原信在邮箱里。邮件服务器拒收的信没有寄出，不列。只有本人、和代管孩子的监护人看得到；这些都不经过 VNAS。
- 导出账本（`GET /api/v1/cloak/profiles/{id}/export`）：一个 ZIP，里面是 `events.jsonl` 原文、另存的读不出来的行（有才有）、`cases.csv`（每家到了哪一步）和 `evidence/` 下的所有信件原件和截图，附一份说明。账本提到、但读不出来的文件列在 `missing.txt`，不让整个导出失败。开始发送之后出错就断开连接，浏览器不会把半个文件当完整的。

## 档案在设置页填

2026-12-22 起（[决定记录](../decisions/2026-12-14-cloak-phase1-departures.md#2026-12-22档案改在设置页填)），档案在设置 → 隐形斗篷里填（`web/src/settings/CloakProfileDialog.tsx`），直接存进设备，不经过 VNAS。原因：VNAS 的模型在云端（[决定记录](../decisions/2026-11-17-assistant-v1-cloud-model.md)），在对话里说的住址、电话、曾用名会发到模型那里。

- 只有姓名和现在住的州必填。曾用名、住过的地址、电话、邮箱可以不填，表单上写着“第一期的信里用不到，以后体检才用”。
- 同意书在表单里：产品服务按姓名、州和是谁的档案写出原文（`POST /api/v1/cloak/profile/consent`），表单显示在勾选框旁边；姓名或州一改，勾选就清掉，等新的原文出来再勾。保存（`PUT /api/v1/cloak/profile`）时带上勾选的那段原文，和产品服务按同样的字段写出的不一致就不保存（422）。账本记 `profile_saved`（来自“设置页”）和 `consent`（原文）。
- 成年人只能填自己的；孩子的由监护人填（这次试用不新建，见上面“这次试用不新建孩子的档案”）。修改时（`GET /api/v1/cloak/profiles/{id}`）读回全部字段，只给本人或孩子的监护人，别的成年人的档案答 404。
- 在 VNAS 里说“帮我开隐形斗篷”，它请你去设置页填。工具说明里写着不要在对话里问或记下住址、电话、邮箱、曾用名，用户说了也不要复述。

### 哪些资料会到云端的模型

| 会到模型那里 | 不会 |
|---|---|
| 你在对话里对 VNAS 说的话 | 档案里的曾用名、住址、电话、邮箱（只在设置页和设备上） |
| 档案的编号、姓名、所在州、是不是未成年 | 发信邮箱的地址、用户名、密码（`cloak_status` 只说填了没有） |
| 每家经纪商的状态、期限、通道、DROP 进度，等你做的事 | 信的全文（只在确认卡片上，卡片在你的浏览器里，不交给模型） |
| 待复核回信的发件人、主题、前 300 字摘要和为什么要你看（待定：可能改成只给编号） | 回信原件和 DROP 截图的内容（截图由工具从 `/nas/` 读出交给产品服务） |
| 工具的结果和拒绝的理由（如“已寄出 3 封”“这家不收邮件”） | |

给 VNAS 的状态是单独的结构（`internal/cloakapi/assistant.go`），不是网页那份，也不是 `cloak.Status` 原样；`cloak.ProfileStatus` 本身也不再带档案的其他字段。`internal/cloakapi` 的 `TestTheAssistantNeverSeesTheProfilesDetails` 填上可辨认的假地址、电话、曾用名和邮箱，逐个调用伙伴套接字上的每个操作和每个工具（包括拒绝），断言答复里一样都没有。

## 要确认的动作

沙箱里的 `anas` MCP 服务器是 `trust: untrusted`，没有 `readOnlyHint` 的工具每次调用前 Hermes 都要审批。产品服务把审批配成确认卡片（`kind: cloak`），与“提交更改”同一套：卡片由工具开始时的参数生成；本人在自己的会话里点确认，产品服务记一次性授权（账号、工具、参数摘要）；工具随后到 `/cloak/apply`，只执行授权过、参数相同、没用过的那一次。拒绝、超时、停止这一轮都等于没做。卡片等本人确认最多 24 小时（和审批本身的超时一样）；确认之后的授权只留 10 分钟，这一轮结束时没用上的也作废（比如工具的调用没到斗篷就失败了），之后的哪一轮再调同一个工具、同样的参数，都要重新出卡片。执行前按现在的状态把卡片重新做一遍：现在不允许了（已经寄过、同意撤回了、回信已经判过），或者要做的和卡片上的不一样了（档案改了名字、换了邮箱），都不执行，卡片记为失败。

- 卡片在 VNAS 窗口里是 `CloakCard`（`web/src/assistant/AssistantPanel.tsx`）：标题、每一项（每封信一项）的全文、说明（这次告诉经纪商哪几样资料、发件人显示名），确认后显示结果。
- 卡片参数取自 Hermes 的 `tool.start` 事件。参照的 Hermes 版本里这个事件带的是完整参数、不去敏（`tui_gateway/tool_progress.py`）；以后 Hermes 若开始去敏，摘要对不上，工具会答“没有执行”，不会多做。
- MCP 工具把模型写的参数原样交给产品服务，没写的可选参数一律不填（`written()`），否则与卡片对不上。

| 工具 | 卡片上看到什么 |
|---|---|
| `cloak_send_letters` | 每封信的收件人、抄送、发件地址和全文（一张卡最多 12 封）；名单里不收邮件的经纪商不能放进来 |
| `cloak_record_drop` | 阶段、截图的路径、说明 |
| `cloak_review_reply` | 那封回信的发件人、主题、摘要，以及要记成的结果 |
| `cloak_send_appeal` | 上诉信的收件人、发件地址和全文，以及按哪条州法、多少天内答复 |
| `cloak_withdraw_consent` | 撤回后不再发信 |

只读、不问的：`cloak_status`（可见档案的编号、姓名、州、是不是未成年，通道、DROP、每家经纪商，以及待复核回信的发件人、主题、摘要和为什么要你看；不给档案的其他字段）、`cloak_todo`（到期的提醒、待复核、等你做的事）、`cloak_guide`（DROP 步骤、某州的通道）、`cloak_brokers`（经纪商名单）。

## 和方案不一样的地方

第一期有十处和方案写的不一样，2026-12-14 用户按建议通过；2026-12-22 又改了一处（档案改在设置页填）；每条的问题、代价和决定见[决定记录](../decisions/2026-12-14-cloak-phase1-departures.md)。其中放在产品服务里、档案不加密、没体检就发信这三条只适用于原型和试用，对外卖之前要重新看。

## 许可与出处

- remove-your-data：Apache-2.0，`internal/cloak/lawpacks/LICENSE`、`NOTICE` 原样保留，移植的 Go 文件头写明出处。
- unbroker：MIT（Nous Research），状态机移植处保留版权声明。
- delistd：MIT，只借思路，没有复制代码。
- 依赖：emersion 的 go-imap/v2、go-smtp、go-message、go-msgauth，都是 MIT。
- 不带 BADBOOL（CC BY-NC-SA）的任何数据。

## 测试与演示

- 测试只用合成身份和进程内的假 SMTP、IMAP 服务器（go-smtp 的服务端、go-imap 的 `imapmemserver`），不连任何真实经纪商或查人网站。
- 各层的测试：`internal/cloak`（通道、账本、回信判定、发信收信、确认授权、演示）、`internal/cloakapi`（给 VNAS 的答复不带档案细节）、`internal/assistantapi/cloak_test.go`（审批变成 `kind: cloak` 的卡片；这一轮结束时作废没用上的授权；没开斗篷时拒绝）、`internal/httpapi/cloak_test.go`（邮箱、检查、档案、账本接口与契约；同意原文对不上不保存；账本不带档案细节）、`ai/tests/test_anas_mcp.py`（工具原样转交参数、截图只读 `/nas/`、没有建档案的工具）、`web/src/assistant/cards.test.tsx`（卡片）、`web/src/settings/CloakSection.test.tsx`（设置页）。
- `internal/cloak/appeal_test.go`：上诉措辞（德州、带延期的科罗拉多、监护人、没有上诉的州），以及拒绝 → 上诉 → 再被拒绝的整条路。`mail_test.go` 的检查邮箱：能登录、密码不对、端口不通、证书不可信，检查时一封信都不寄。
- `go test ./internal/cloak -run TestFamilyDemo -v`：一家三口，加州的 Ava 走 DROP（开始、提交、截图、到期提醒）；德州的 Ben 按德州法发信；纽约的 Cleo（16 岁，Ava 代管）按通用请求从 Ava 的邮箱发信。假经纪商回信（真回信、伪造的回信、退信、要补材料），账本逐步打印。

## 关联

- 代码：[`internal/cloak`](../../internal/cloak)、[`internal/cloakapi`](../../internal/cloakapi)、[`internal/assistantapi/approvals.go`](../../internal/assistantapi/approvals.go)、[`ai/assistant/anas_mcp.py`](../../ai/assistant/anas_mcp.py)
- [ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md)：沙箱、伙伴套接字、确认卡片
