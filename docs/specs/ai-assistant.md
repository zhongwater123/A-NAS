# AI 助手

状态：implemented
更新时间：2026-11-18

## 目标

每个成员在桌面的“AI 助手”中拥有自己的智能体：能读本人的文件、共享空间与本人可见的照片，能在自己的助手目录中自由工作；对本人文件和 Agent空间的任何更改都要本人确认，任何情况下都不能破坏他人的数据或越出这些范围。

## 非目标

- 不让助手联网（联网搜索、语音合成等）；它操作桌面的工具只操作成员正在用的 WebOS 页面，不打开网站。也不提供外部消息平台（微信、飞书等）的入口；定时任务的结果只在 VNAS 与桌面提示中查看（[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 8）。终端、代码执行、子任务、提问与看图可以用：它们在沙箱中以本人身份运行，改不了本人与共享的文件。
- 不写照片、图库、用户标签或 AI 纠错；不读快照。
- 不提供更换模型服务商、自填模型地址或本地模型：V1 只用云端的 DeepSeek，本地模型在以后的版本中接入。也不按成员开关：设备有密钥时全部成员都有助手（[决定](../decisions/2026-11-17-assistant-v1-cloud-model.md)）。在本地模型之前，成员与助手的对话、助手读到的文件内容与照片信息、它看的照片画面与桌面画面、剪辑时视频的关键帧都会发到 DeepSeek 的服务器，见“管理员填写密钥”。
- 不让管理员看到或代为确认成员的助手对话、记忆与待确认更改。
- 不提供 Hermes 自带的网页控制台；模型、工具、插件与技能目录的配置不对成员开放（[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 9）。

## 访问范围

| 位置 | 读 | 写 |
|---|---|---|
| 本人的助手目录 | 可以 | 可以，直接写 |
| 本人的个人空间（含本人的回收站条目） | 可以 | 新建、修改、复制、移动、改名、删除，每批经本人确认 |
| 共享空间（含本人的回收站条目） | 可以 | 不可以 |
| `共享空间/Agent空间/<本人>` | 可以 | 同个人空间，每批经本人确认 |
| `共享空间/Agent空间/<其他成员>` | 可以 | 不可以 |
| 本人的私有图库、共享图库 | 可以（列表、元数据、搜索、缩略图） | 不可以 |
| 快照、其他成员的个人空间、私有图库与回收站（包括管理员已获查看授权的） | 不可以 | 不可以 |
| 系统设置、应用、宿主机、局域网与外网 | 不可以（操作桌面时见下一行） | 不可以（同上） |
| 成员的 WebOS 桌面（VNAS 窗口里对话时） | 成员看得到的窗口；只读查看的他人空间与图库、快照里的内容除外 | 像成员一样操作；删除、移动、改名、分享、复制、恢复、问题反馈与设置类的写入先经成员允许，终端、Docker 与应用中心里的每一步先经允许 |
| 本人的剪辑项目（剪辑工具，只在规划进程里剪辑中心发起的规划对话中，[ADR 0038](../adr/0038-keep-montage-media-in-the-photo-library.md)） | 这一轮任务的卡片目录、音乐段落与成员的要求（文字，没有画面） | 只能交回这一轮的规划；规划进程另外只有记忆与技能的工具 |
| 发起这段对话的设备上的虚拟伙伴（伙伴工具，[#414](../decisions/2026-11-06-companion-v1.md)） | 只有命令的结果：动画播完没有、是否睡着或被锁 | 播放动作、说话气泡、移动与抛出、睡觉与叫醒、加锁，不经确认（只改变这块屏幕上伙伴的样子，不碰数据，见[虚拟伙伴](virtual-companion.md#让伙伴做动作说话)）；定时任务不能让伙伴做事，调用得到“没有在用的桌面”（[虚拟伙伴](virtual-companion.md#定时任务不能让伙伴做事)） |

## 名称与外观

- 名称（[决定](../decisions/2026-10-16-assistant-name-vnas.md)）：产品界面中称为“VNAS”，包括桌面、启动器、程序坞、窗口标题与窗口中的全部文案；文档与代码中仍称“AI 助手”（assistant）。尚未改名、留待另行安排的两处：模型回答时还不知道自己叫 VNAS（人设随 Hermes 的 `SOUL.md` 决定，尚未确定）；沙箱中的工作目录仍是 `/nas/助手`，展开“处理过程”时的路径里可见。
- 图标：用户指定的 logo（白底黑白线稿的短发女孩肖像，原图 1254 px）是 VNAS 的应用图标，也是它在窗口里的形象：桌面、启动器、程序坞、窗口标题栏、欢迎页和每条回复旁的头像都用这一张图，回复旁的头像左右镜像，让她面向文字；侧栏不放标识与标题。图铺满白色圆角底板、不加光泽，放在浅色表面上时加一圈细边。随前端发布的是缩到 192 px 的 WebP（约 9 KB），为最大显示尺寸（欢迎页 64 px）的三倍。
- 安全说明（2026-10-16 用户决定）：侧栏底部只写“你的私人 Agent”，鼠标指向、键盘聚焦或点按时弹出说明，分“安全、可控、隐私”三点，用不懂技术的家人能看懂的话写。说明只写本规格与 [ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 实际保证的事：看得到哪些文件、改动文件前要本人确认、有风险的命令要本人允许、旧文件进回收站、家里其他人与管理员看不到对话和记忆；在本地模型接入前不写“数据不出设备”一类的话。
- 回复中的代码块（2026-10-16 用户反馈 Streamdown 自带的下载、复制按钮“格格不入”）：顶部一条窗口自己的标题栏，左边是语言，右边是“复制”，局域网明文 HTTP 下也能复制；Streamdown 给代码块、表格、图表与图片自带的按钮全部关闭，代码块不再提供下载。
- 回复中的 Markdown 图片只显示 A-NAS 本机地址上的（以及 `data:` 图片）；外部地址的图片不加载，显示为带图片图标的链接，写着图片的说明文字（没有时为“外部图片”），成员点开才在新标签页访问。否则模型写出的图片地址会让成员的浏览器连外，与沙箱没有网络的前提相悖；桌面的 CSP 也拦截外部图片（[局域网 Web 访问](lan-web-access.md#边界与失败)，issue #161）。
- 配色：窗口与线稿一样是黑白的。对话区是白底点阵（dot grid），侧栏是浅灰纯色，“新对话”、用户的消息、发送与确认按钮和待确认卡片用黑色；彩色只留给结果：失败与删除用红色，已执行的更改用绿色，差异对比保留红绿。

## 场景

### 没有密钥

- Given：设备上没有 DeepSeek 的密钥：管理员还没有填写，或已经删除。
- When：成员查看桌面。
- Then：桌面上的“VNAS”打不开，图标下写“需管理员设置”；管理员看到的是“未填写密钥”，点它打开“设置 → VNAS”。已经打开的 VNAS 窗口写明管理员还没有在“设置 → VNAS”中填写 DeepSeek 密钥。不为任何成员创建实例、目录或套接字，模型网关与定时任务的唤醒器不运行。已有成员的助手目录、对话、记忆与定时任务保留，重新填写后照旧可用。

### 管理员填写密钥

- Given：管理员在“设置”中打开 VNAS；其他成员看不到这一页，也读不到、改不了密钥。
- When：点“填写”，粘贴 DeepSeek 的 API 密钥并保存。
- Then：保存前对话框写明，成员与 VNAS 的对话、VNAS 为回答读取的文件内容和照片信息、它查看的照片和桌面画面，都会发到 DeepSeek 的服务器处理，剪辑时会把视频的关键帧发给模型；管理员勾选同意后才能保存，没有勾选的请求被拒绝（`acknowledgement_required`），不像 DeepSeek 密钥的被拒绝（`invalid_key`）。保存时 Host Agent 写入密钥、重启模型网关并等它起来，经网关问 DeepSeek 一次 `GET /v1/models`（不花 token）：回 401 或 403 时密钥不留，放回之前的密钥（没有就删掉并停网关；之前的密钥在写入新密钥前多留一个文件名，靠改名放回，磁盘满时也放得回；放不回时被拒的密钥也删掉、网关停下，请求报错），请求被拒绝（`key_refused`，对话框写“DeepSeek 拒绝了这个密钥，没有保存”）；问不到（网关没起来、DeepSeek 连不上或回别的）时照样保存，页面提示“已保存，但暂时连不上 DeepSeek，没能确认密钥可用”。之后每次打开这一页、网关在运行时都再问一次，已保存的密钥被拒时在“已填写”旁标“密钥无效”，并写明要替换（[#952](https://github.com/zhongwater123/A-NAS/issues/952) P0-9）。之后页面只显示“已填写”，可以“替换”或“删除”，不再显示密钥。密钥由 Host Agent 用本机的凭据密钥加密保存（`systemd-creds`），只有模型网关的单元读得到，不写进日志，也不进成员的沙箱。网关出错或未运行时，页面在“已填写”旁写明。侧栏的“你的私人 Agent”说明不变。

### 全部成员都有

- Given：设备上有密钥。
- When：管理员保存密钥，新建成员，或已有的成员登录、被重新启用。
- Then：这位成员不需要谁开启就有 VNAS，管理员也一样：Host Agent 为每个已启用的成员准备助手目录、实例的密钥与配置，并启用入口；没有按成员关闭的开关。停用的账号不会因为保存密钥而重新有助手；删除账号时它的助手一并删除（[重新启用与删除账号](account-enable-and-delete.md)）。助手没能准备好不影响账号本身：改密码、重新启用照常完成，下一次同步或保存密钥时再准备。数据卷没有挂载时先准备好配置，挂载后 Host Agent 对数据卷的定期整理（15 分钟内）补上助手目录。

### 管理员删除密钥

- Given：设备上有密钥。
- When：管理员在“设置 → VNAS”中点“删除”并确认。
- Then：密钥从设备上删除，全部成员的 VNAS 停止，桌面回到“没有密钥”；助手目录、对话、记忆与定时任务保留，重新填写密钥后恢复。之后仍到达的启动（例如“立即运行”）什么都不运行：文件代理拒绝立即运行，助手的单元没有密钥不启动。

### 首次打开

- Given：设备已开启助手，成员第一次打开“AI 助手”。
- When：窗口打开。
- Then：Host Agent 为该账号建立助手目录、`共享空间/Agent空间/<账号>` 与实例套接字；之后产品服务经套接字启动该账号的实例。其他成员的实例与目录不受影响，也看不到这个成员的。

### 对话列表

- Given：成员与助手有过多次对话。
- When：打开“AI 助手”。
- Then：侧栏按最近时间列出本人的对话，标题由助手在第一轮后自动生成，可以改名（最多 100 字，本人的对话之间不能重名）和删除；点开一个对话显示完整历史，可以接着聊。新回复逐字出现；一轮中的读文件、搜索、提交更改等动作折叠成一行“处理过程”，进行中显示当前动作，结束后显示动作数，展开可看每一步。数据来自 Hermes 的会话接口，经产品服务转发，只包含本人的对话。

### 停止回答

- Given：助手正在回答。
- When：成员点“停止”。
- Then：Hermes 中断这一轮；已完成的动作留在记录中，回复标为“已停止”，没有英文的内部提示。成员可以接着发下一条。

### 离开正在回答的对话

- Given：助手正在回答。
- When：成员切到另一个对话、关闭窗口或刷新页面。
- Then：这一轮在后台继续，侧栏中这个对话标为“正在回答”；回到这个对话时看到已完成的部分，回答继续逐字出现，等待确认的卡片仍在。成员退出登录后，助手的连接在 30 秒内被切断，未完成的这一轮随之中断（[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 10 与后果）。

### 查看与清除助手记住的内容

- When：成员打开助手的“记忆”。
- Then：看到助手记住的每一条（包括它对成员本人的记录）和它自己创建的技能，可以查看全文、逐条删除或全部清除；清除后的新对话不再带入这些内容。删除的技能移进归档，可以找回，不再进入对话。系统附带的技能不在其中，也不能删除。对话不属于“记忆”：继续以前的对话时，那个对话开始时的记忆仍在其中，助手也能从以前的对话中检索到相关内容；所以页面写明只有同时删除全部对话，清除才彻底，全部清除时可以选择一并删除（[研究](../research/hermes-agent-runtime.md#记忆与自建技能)）。

### 读取与搜索

- Given：成员的助手已启动。
- When：成员让助手查找或总结个人空间、共享空间或 Agent空间中的文件。
- Then：助手用 Hermes 自带的文件工具直接读取与搜索；结果与该成员在文件管理中能看到的一致，不包含其他成员的个人空间、他人的回收站条目与快照。

### 搜索照片

- Given：成员的私有图库与共享图库中有照片。
- When：成员让助手“找去年在海边拍的照片”。
- Then：助手经相册的只读工具按画面内容搜索，按拍摄时间筛出去年的，在回复中列出名称与拍摄日期；窗口在回复下方显示这些照片本身：一张时是大图，几张时排成网格（最多 12 张，其余的名称在文中可点），点开在相册中打开；已删除或看不到的照片显示为打不开的占位。文中的照片名称也可以点开。结果只来自本人的私有图库与共享图库；即使该成员是管理员并持有查看授权，也不包含其他成员的私有图库。照片的画面不交给模型，模型只知道名称、拍摄时间、所在图库、本人的标签与相册，以及设备从照片上读出的文字（见“问证件和票据上写了什么”）。

### 问证件和票据上写了什么

- Given：成员的图库里有身份证、银行卡、发票、回单或小票的照片，设备已经读出它们的文字（[OCR 实施方案](../architecture/photo-ocr.md)）。
- When：成员问“我的身份证号码是多少”“身份证什么时候到期”“上个月那张发票多少钱”。
- Then：
  - 助手在相册里按类型或文字搜索一次，就拿到照片的类型和读出的字段，不取画面，也不去翻文件；
  - 回答里的证件号、卡号、账号和流水号由窗口显示：助手只知道它们的句柄，窗口用成员自己的会话向相册换成真实的号码，可以复制，旁边能打开那张照片；
  - 还没有人核对过的字段，助手说明是机器识别、可能有误，窗口在号码旁标“待核对”；
  - 照片已删除、成员已看不到它，或它所在的图库关了“照片中的文字”时，窗口在那个位置显示“（无法显示）”，不显示号码。
- 号码只在 A-NAS 的助手窗口里换成真实的值。定时任务的结果、通知和虚拟伙伴的气泡里仍是句柄。

### 看照片的画面

- Given：成员的私有图库或共享图库中有照片；看图的模型是云端的 DeepSeek。
- When：成员让助手“找到我钓鱼的照片，看看里面都有什么”，或问到名称、时间、标签回答不了的画面内容。
- Then：助手先搜到照片，再逐张取出画面交给配置的模型去看，按看到的内容回答，并在回复中列出这些照片（回复下方显示照片本身）。交给模型的是最长边不超过 1600 像素、去掉原图元数据（包括拍摄地点）的 JPEG；视频没有画面可看。它看不了另一个成员私有图库里的照片，也看不了证件、银行卡、票据、写有长号码的照片和文字还没读完的照片（[决定](../decisions/2026-11-10-assistant-view-of-documents.md)）：这些照片它读文字。处理过程中能看到它取了哪几张、问了模型什么。这些画面会发到 DeepSeek 的服务器。

### 照片里是谁、在哪里拍的

- Given：相册还不能识别人物；拍摄地点只来自原图的 GPS。
- When：成员问助手“我和妈妈的合照有哪些”或“这张是在哪里拍的”。
- Then：助手说明它认不出照片里的人，给出能做的：按内容找多人合影，或按时间、相册与标签找。地点按这张照片原图记录的经纬度回答（换算成大致地点并说明依据），原图没有记下位置就如实说不知道；不编造人物或地点。它也能说出原图记录的其他信息，例如相机、镜头与曝光。

### 不改照片

- When：成员让助手给照片加标签、改名、删除或放进相册。
- Then：助手说明它对相册只能读，请成员在相册中操作；相册中什么都不变。

### 在助手目录中工作

- When：助手整理笔记、生成报告或保存中间结果。
- Then：文件直接写入助手目录，不需要确认；助手目录写满容量上限时写入失败，助手报告空间不足。

### 修改本人的文件

- Given：成员让助手修改个人空间里的 `计划.md`、删除两个旧文件并新建一个文件夹。
- When：助手把新内容写入助手目录的暂存区，并“提交更改”。
- Then：这一轮停下等待成员的决定，个人空间中的文件此时都没有变化。这个对话中出现一张确认卡片，列出每项操作、修改的差异或新文件预览、删除的文件名，按钮只有“确认”与“拒绝”。每个文件最多显示前 64 KiB，写入写明前后的大小；新内容超过预览长度时写明还有多少字节没有显示，预览切断了一个 UTF-8 字符时也把整个字符计入未显示量。不是文本时写明无法显示，成员要先勾选“有文件没有完整显示，我知道确认后会写入全部内容”才能确认。短文件结尾的非法 UTF-8 字节不能丢弃后冒充完整文本；旧内容不是文本时单独提示，不把空预览当作空文件，也不声称已显示旧内容的开头（[#172](https://github.com/zhongwater123/A-NAS/issues/172)）。卡片只属于发起它的对话（[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 4）。

### 复制文件到个人空间

- Given：共享空间里有一张图片或一段视频。
- When：成员请助手把它复制一份到个人空间。
- Then：卡片写明从哪里复制到哪里、多大；确认后文件代理以成员身份复制，目标已有同名文件时旧文件进回收站，共享空间里的原文件不变。来源或目标在确认前后变化时不执行，助手照实告诉成员。

### 运行有风险的命令与代码

- Given：助手要在自己的目录里删除一个文件夹，或运行一段代码。
- When：Hermes 判断这条命令有风险，或这是一段代码。
- Then：对话中出现命令卡片，显示完整的命令或代码，说明它只影响助手自己的文件夹和对话记录；成员可以允许一次、在这个对话中都允许（Hermes 提供时）或拒绝。拒绝或超时时命令不运行，助手不换个方式再试。

### 助手提问

- Given：助手需要成员在几个做法里选一个。
- When：它用提问工具问成员。
- Then：对话中出现问题卡片，可以点选项或写回答，也可以跳过；回答后助手在同一轮中接着做。

### 卡片只在发起它的对话中

- Given：助手在一个对话中等待确认。
- When：成员打开另一个对话。
- Then：那个对话中没有这张卡片，也没有汇总所有待确认更改的列表。这一轮仍在进行时（见“离开正在回答的对话”），侧栏中发起它的对话带“等你确认”的标记，回到这个对话时卡片仍在；同一成员的另一个窗口也能在那个对话中确认。

### 回答过的卡片随即收起

- Given：助手在一个对话中接连请求确认（例如反复运行命令、操作桌面或提问）。
- When：成员允许、拒绝或回答一张卡片（在这个窗口或同一成员的另一个窗口），或这一轮结束、停止、超时。
- Then：这张卡片立即从输入框上方收起；那里只留下还在等成员回答的卡片，不堆叠、不遮挡对话（2026-10-21 用户反馈）。结果由“处理过程”中的那一步与助手的回复说明。

### 本人确认

- Given：确认卡片还在等待。
- When：成员在自己的登录会话中点“确认”。
- Then：文件代理以成员本人身份按顺序执行卡片中显示的内容；删除的文件与被覆盖的旧版本进入本人的回收站，可以从回收站恢复。活动记录写“由助手提议，本人确认”。卡片收起，助手在同一轮中收到结果并据此回答。

### 拒绝、超时与停止

- When：成员点“拒绝”，或在等待时限（`approvals.timeout`）内没有回答，或停止这一轮。
- Then：什么都不改变，卡片收起，不再能确认；助手在同一轮中得知用户没有同意，不换个方式再提交，除非成员再次要求。时限过后再点确认无效。

### 卡片之后的变化

- When：卡片出现后，助手又改写了暂存区中的同一份草稿，或目标文件被改动（例如成员自己在文件管理中编辑了它）。
- Then：确认后写入的仍是卡片中显示的内容，之后对草稿的改写不会被写入；目标已被改动时不执行，卡片提示“文件已变化，请让助手重新提交”。同一张卡片只能执行一次。

### 数据卷空间不足

- Given：提交的更改要写入或复制的大小，加上确认卡片保存的草稿副本与旧内容预览，会让数据卷的剩余空间低于保留容量（卷容量的 5%，至少 10 GiB，与文件、相册相同）。
- Then：不出现确认卡片，助手收到“数据卷剩余空间不足”。卡片出现之后空间才不够时，确认后不执行任何一项，助手照实告诉成员。只新建文件夹、移动、改名或删除的更改不占空间，照常进行（[#181](https://github.com/zhongwater123/A-NAS/issues/181)）。
- 复制文件夹时，执行前重新统计文件夹的内容大小；前面的操作执行期间大小或可用空间又变化时，复制前再次检查，失败按下节报告已完成的项。

### 同一批操作改写复制来源

- Given：同批中前面的写入、复制、移动或删除会改变后面复制的来源，包括来源文件夹的内容和回收站中的内容；或者复制的目标在来源文件夹中。
- Then：不出现确认卡片，助手收到“复制来源与本批更改的路径重叠，请拆成两批提交”，先完成前一批再重新提交复制。

### 部分失败

- Given：一批操作执行到中途时目标空间写满或数据卷离线。
- Then：执行停在失败的一项，助手收到已执行与未执行的操作并照实告诉成员；已执行的删除与覆盖仍可从回收站恢复，不自动回滚。

### 写入不允许的位置

- When：助手提交的更改指向共享空间中 `Agent空间/<本人>` 以外的位置、其他成员的子目录，来源不是暂存区中的文件，或路径中间经过链接（包括成员自己建的）。
- Then：不出现确认卡片，助手收到原因；即使绕过提交，执行进程也会被 Landlock 拒绝。

### 只有本人能确认

- When：管理员的会话、其他成员的会话或助手自己的通道尝试确认某成员的待确认更改，或 Hermes 在没有本人点击的情况下应答“同意”。
- Then：请求被拒绝，更改不执行；助手在对话里声称“用户已同意”不产生任何效果。

### 没有登录就到不了助手

- When：产品服务在成员没有有效登录会话时（例如被攻破后）要连到这位成员的助手、为卡片读取文件或登记确认。
- Then：文件代理与执行方各自核对会话，全部拒绝：产品服务自己连不到任何成员的实例，只有凭这位成员正在登录的会话才能连到这位成员的，确认也只能凭这个会话登记（[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 10）。

### 安排定时任务

- Given：成员对助手说“每天早上 8 点，告诉我共享空间昨天新增了哪些文件”或“下午 3 点提醒我交电费”。
- When：助手处理这句话。
- Then：助手用 Hermes 的 `cronjob` 建一个定时任务，告诉成员第一次在什么时候运行，结果会出现在“定时任务”里、桌面上会提醒；不在对话里等到点。时间按这台 NAS 的本地时间。

### 定时任务按时运行

- Given：成员有一个到期的定时任务，成员在不在线、助手窗口开没开都一样。
- When：到了任务的时间。
- Then：任务在成员自己的沙箱中运行，能读的与对话中相同，只能写助手目录；需要成员确认的命令、代码与“提交更改”被拒绝，回答里说明，由成员回到对话里确认。每次运行是一段对话，不出现在对话列表中，而在“定时任务”中这个任务的运行记录里。

### 剪辑中心的后台规划

- Given：成员在剪辑中心点了“开始”或“重新规划”，之后关掉了浏览器。
- When：剪辑任务走到规划。
- Then：NAS 凭成员点击时留下的授权（7 天、最多 5 轮），在成员的规划进程里开一次对话，标题“剪辑规划 · <项目名> · <轮次编号>”，留在成员的对话历史里，成员可以打开接着说；不出现在“定时任务”里，不弹出提示。规划进程只有剪辑、记忆与技能的工具，不能自己看文件与照片；Venus 选片时，规划发起方把作品勾选素材的关键帧附在对话里（[按画面选片](venus-pick-by-pictures.md)），规划进程停下后删掉这些图；成员的记忆与技能照样进提示，用云端模型时随请求发出；结束后照常后台复盘，学到的做法写成技能（[剪辑中心](videocut-center.md)、[规划会话](../architecture/videocut-planning-session.md)）。

### 得知任务的结果

- Given：一个任务刚运行完，或在成员离线时运行过。
- When：成员在线，或下次登录后。
- Then：一分钟内桌面右上角弹出提示，写着任务名与回答的开头（没有完成时写“没有完成”与原因），点“查看结果”在 VNAS 中打开这次运行；提示 12 秒后自己收起，指着时不收。没读的结果在 VNAS 的“定时任务”上计数，任务上标“新结果”，打开这次运行就算读过，在其他设备上也不再提示。同一个任务每次只提示最新的一次；回答只是“无事可报”（Hermes 的 `[SILENT]`）的运行不提示。运行的开头显示“定时任务按计划运行”，任务要做的事收在下面，不显示 Hermes 给运行的内部说明。
- 在本地控制台（全家共用的宿主机屏幕）上，提示只写“VNAS 定时任务 · 时间 · 有新结果”，失败时加“没有完成”，不写任务名与回答；“查看结果”照常在 VNAS 中打开（[虚拟伙伴](virtual-companion.md#宿主机屏幕上别处来的内容只显示状态)）。

### 管理定时任务

- Given：成员打开 VNAS 的“定时任务”。
- When：查看或操作一个任务。
- Then：每个任务显示名称、什么时候运行、要做的事、下次运行与上次运行的结果，可以立即运行（显示“已开始运行，完成后会通知你”，几秒内开始，结果由通知告知）、暂停、继续、查看运行记录，以及确认后连同运行记录一起删除。立即运行不改变任务原定的下一次运行时间；运行暂停的任务时，Hermes 会同时恢复它的定时；正在运行的任务与已经结束（一次性任务跑完、次数用完）的任务不能立即运行。改任务的内容或时间在对话里说。没有任务时，页面给出几个可以直接说的例子。

### 让 VNAS 操作桌面

- Given：成员在 VNAS 窗口里说“帮我打开相册”“打开文件管理，进入共享空间”。
- When：VNAS 处理这句话。
- Then：VNAS 用操作桌面的工具查看桌面（每个打开的窗口和它的控件），在成员自己的浏览器里点击程序坞、窗口里的按钮、输入框，就像成员自己操作；被点的控件闪一下黑框，成员能看到它在哪里操作。“处理过程”里显示“查看桌面”“点击”“输入”“按键”“滚动”。VNAS 自己的窗口不在它看到的桌面里，输入框里的密码也看不到。它不能打开网址，也不会离开这个桌面。

### VNAS 看桌面的画面

- Given：成员问“你看看我屏幕上这张图是什么”“设置里那个红色的提示说的是什么”，或快照里的文字说明不了的内容（照片与图片里是什么、颜色、布局、窗口叠在哪里）。
- When：VNAS 处理这句话。
- Then：VNAS 取成员桌面此刻的画面：成员的 VNAS 窗口把当前的 WebOS 页面画成一张 PNG（与“问题反馈”的截图是同一张画法，最长边不超过 1600 像素，不含 VNAS 自己的窗口），VNAS 再用 Hermes 的 `vision_analyze` 把它交给看图模型，对话里留下的是模型对画面的文字描述。要点击画面上看到的东西时，VNAS 可以让画面上的每个控件标出它的编号（如 `e12`），再按编号点击。“处理过程”里显示“看桌面画面”，接着是“看图”和它问的问题（2026-10-21 用户决定开放，[研究](../research/hermes-agent-runtime.md#让-vnas-操作-webos)）。
- 画面是页面按当前状态重新画出来的，不是屏幕录制：窗口、打开的菜单、内容、滚动位置与正在播放的视频画面都与成员看到的一致；第三方应用的内嵌页面可能是空白。
- 画面发到云端的 DeepSeek；“VNAS 不能查看”的区域在画面里不遮挡（用户 2026-10-21 决定开放时助手还在试用；2026-11-17 用户决定 V1 照现在的实现，[决定](../decisions/2026-11-17-assistant-v1-cloud-model.md)）。

### 确认会删除、移动、分享或改动设置的一步

- Given：VNAS 在桌面上的一步（点击、输入后按 Enter、按键）让页面向 NAS 发出删除、移到回收站、移动、改名、粘贴、分享或发消息给成员、复制、恢复、问题反馈，或改动设置、账号、存储、应用与容器的请求，不论按钮叫什么名字（2026-10-21 用户决定，[#160](https://github.com/zhongwater123/A-NAS/issues/160)）。
- When：页面要发出这个请求。
- Then：请求先停住，VNAS 窗口里出现一张卡片，例如“VNAS 想点击‘确定’（‘移到回收站？’）”，写明在哪个窗口、会做什么（“这一步会删除内容”）、多少秒内不回答就不执行。成员点“允许”，这一步引起的请求才发出；点“不允许”或 25 秒内不回答，请求不发出，应用显示“没有允许 VNAS 这一步，什么都没有改”，VNAS 照实告诉成员。同一步引起的几个请求只问一次。新建文件夹、相册、合集与歌单，加入相册、合集与歌单，收藏、标签、播放进度与已读不问；没有列出的请求一律先问。
- 只看、打开窗口、进入文件夹、搜索不问。成员自己在桌面上点了或按了键之后，或 VNAS 的一步过去 15 秒后，页面的写入算成员自己的。

### 终端、Docker 与应用中心里的每一步先问

- Given：VNAS 要在“设置”的终端、Docker 或应用中心里点击、输入或按键。
- When：轮到这一步。
- Then：先出现卡片“VNAS 想点击‘停止’”（在“Docker”中），成员允许才执行，之后 30 秒内同一窗口里的后续步骤（例如应用自己的“确定”）不再重复询问；不允许或 25 秒内不回答，这一步不执行。这几处的操作直接作用于宿主机与容器。

### VNAS 看不到的内容

- Given：管理员在文件管理或相册里打开了对某位成员的只读查看，或备份中心里打开了快照中的文件、找回结果或历史版本。
- When：VNAS 查看桌面。
- Then：这些区域在它读到的桌面里只是一行“他人的个人空间（只读查看）（VNAS 不能查看）”，里面的文件名、照片与文字都不在其中，也点不了。桌面的画面不遮挡这些区域，见“VNAS 看桌面的画面”。

### 按键

- Given：VNAS 要按键。
- When：它按 Enter、Escape、Tab、空格、方向键、PageUp、PageDown、Home 或 End，或在输入框里按 Backspace、Delete。
- Then：按在它上一次操作的控件上（不会落到 VNAS 的输入框）。在输入框以外按 Backspace、Delete，或按组合键与其他键，这一步被拒绝，VNAS 改用界面上的按钮。

### 没有 VNAS 窗口时不能操作桌面

- Given：定时任务在运行，或成员关掉了 VNAS 窗口而回合还在继续。
- When：VNAS 想操作桌面。
- Then：定时任务没有操作桌面的工具；窗口关掉后，这些工具的调用得到“没有在用的桌面”。两种情况下 VNAS 都说明需要在 VNAS 窗口里对话才能操作桌面。成员另一个打开着同一对话的窗口只跟着显示回复，不会也去点击。

### 在哪个窗口发消息，就在哪个窗口操作

- Given：同一成员在电脑和客厅电视上都打开着同一段对话。
- When：成员在电脑上发消息。
- Then：电脑上的 VNAS 窗口在发出这句话前成为这一轮的浏览器，操作与确认卡片都只出现在电脑上；这一轮进行中，电视上的窗口不能接手。下一轮从哪个窗口发，就由哪个窗口操作；关掉不再操作的那个窗口，不影响正在操作的窗口。

### 助手在回答之后记下的内容

- Given：Hermes 的后台复盘在一轮回答之后改了助手的记忆或技能。
- When：成员的窗口还开着，或已经关闭。
- Then：窗口开着时，这一轮下方显示 Hermes 的说明（例如“自我改进回顾：记忆已更新”）和“查看记忆”，新一轮开始时消失；窗口已关闭时复盘照常跑完，产品服务为此最多再保持 2 分钟连接，改动在“记忆”中可见。复盘只能写记忆与技能、读文件，不能运行命令、写文件或提交更改（[研究](../research/hermes-agent-runtime.md#后台复盘与闲时整理)）。每周一次，在助手未运行时，Hermes 把 30 天没用的自建技能移入归档，与删除的技能一样不再进入对话。

## 边界与失败

- 实例只看得到三处挂载：个人空间（只读）、共享空间（只读）、助手目录（读写）；没有网络，只经 Unix 套接字访问模型网关（单独的服务，持有密钥，只转发 Hermes 对模型的两种请求，并按对端身份记下是哪位成员）与 MCP 端点、产品服务的伙伴套接字（伙伴与操作桌面的工具都经它），以及相册服务只读的助手套接字。后两个套接字由 systemd 持有，产品服务或相册服务重启不影响正在运行的实例；定时任务与闲时整理的沙箱里没有伙伴套接字。
- 到实例的连接只经文件代理，以成员正在登录的会话为限：退出登录、会话过期或账号停用后 30 秒内被切断；Host Agent 重启时窗口断开并自动重连。窗口只能使用 `hermes serve` 中白名单列出的方法与事件，其余由产品服务拒绝；Hermes 发来的审批从不直接交给窗口。
- 实例以本人 Linux 身份运行，附加组只有 `a-nas-users`；看不到实例外的进程，不能 ptrace，没有任何能力。两处空间的回收站在实例中只显示本人的文件夹。
- 助手在每个对话中都知道它代表哪位成员、目录规则与暂存流程（随系统提供的技能），不需要先探索。
- 模型网关不可用时，助手报告“模型暂不可用”；文件、相册与其他功能不受影响（[架构不变量](../architecture/OVERVIEW.md#不变量) 1）。
- 上游在网关发出响应前断开，网关只返回一次 502。事件流已经开始时，保留已经转发的字节并关闭连接，不再写第二个状态行，也不补成功标记。网关不会重发请求。没有长度或分块边界的响应，单靠连接关闭无法判定回答是否完整。回答的结束原因由客户端判断，不能把 HTTP 200 当作模型已经答完。
- 窗口只显示中文的失败说明，按错误码选择（实例无响应、正忙、对话不存在、重名、更改已处理等）；Hermes 与模型服务商的英文错误只留在日志中。
- 数据卷离线时助手不可用，不回退到系统盘；实例崩溃时由下一次请求重新启动，进行中的确认随这一轮作废。
- 一轮没有正常结束时（服务商出错、被停止等），对话中这一轮已执行的步骤照常显示，下面是 Hermes 的一行中文提示（“这一轮没有完成，其中一些操作可能已经执行；重新发送前请先确认结果。”），以后打开这个对话也一样。一个对话仍然显示不了时，只有这个对话区显示“这个对话暂时无法显示”，侧栏、其他对话与等成员回答的卡片照常可用，可以开始新对话，不需要重新载入 WebOS；对话的记录再变化时重新显示（[调查](../investigations/2026-10-21-vnas-window-crash-and-stacked-cards.md)）。
- 成员登录 WebOS 时实例在后台启动，登录期间常驻，打开助手时直接连上（开发机上实例已运行时，从点开到窗口可用 0.7 秒）；全部会话结束（退出登录或过期）后约 45 秒退出；账号停用时，由 Host Agent 停止并禁用其助手、API socket、定时任务与复盘单元，屏蔽再次激活，安装与更新也不为停用账号启用单元；停用时实例仍在被保活或唤醒，停用照样成功（[调查](../investigations/2026-11-03-assistant-disable-start-race.md)）。登录后立即打开时，窗口在实例启动完成前显示“正在连接 VNAS”（冷启动在实验 NAS 上约 5 秒，开发机 5.5–11 秒）。同一成员同时打开多个窗口时共用一个实例（[研究](../research/hermes-agent-runtime.md#登录即启动并常驻)）。
- 实例内存上限 2 GiB（[单元](../../deploy/systemd/system/anas-assistant@.service)的 `MemoryMax`，没有设回收阈值；开发机用真实模型多轮对话后常驻约 375 MB、峰值不超过 442 MB）；任务数上限 256。
- 操作桌面的一步最多等 30 秒（产品服务等窗口回答的时限），所以确认卡片 25 秒内不回答就不执行；一个成员的窗口每分钟最多收到 120 步；快照不超过 14,000 字符，更长的部分省略并提示滚动或关掉不需要的窗口。桌面的画面在成员的浏览器里画（开发机上一次约 2 秒，页面刚载入后的第一次更久），PNG 的 base64 不超过 4,000,000 字符（过大时缩小重画），窗口交给产品服务的一条结果不超过 5 MiB。
- 定时任务由 root 的唤醒服务每轮处理后等待 30 秒再检查；单个账号最多占用十秒，异常不阻断后续账号，因此故障账号较多时一轮会延长。只读取不超过 4 MiB 的普通 jobs.json 文件；启动前经 Host Agent 确认账号仍活动，核验失败不启动。一轮里先启动 Hermes 的 gateway（开发机上约 8 秒就绪），到期的任务都结束后停掉它，所以任务比到点晚十来秒开始；成员点“立即运行”的任务也在这样的一轮里执行，由文件代理核对在线会话后记下请求并启动这一轮，成员的实例里从不运行任务；一轮最长 1 小时，到时仍在运行的任务被停止。一轮为之启动的到期任务在它结束后一个都没有变时（Hermes 没有接手，或成员自己的进程往任务表里写了一条），下一轮推迟 2 分钟启动，之后每次加倍，最长 1 小时；有别的任务到期时照常立即启动。成员登录期间产品服务每分钟查看一次任务是否运行完，所以结果最晚约一分钟后提示。
- 一次“提交更改”最多 100 项操作，说明与路径合计不超过 64 KiB；暂存文件每个不超过 64 MiB，合计不超过 256 MiB（复制不经暂存，不受这两项限制）。超出时不出卡片，助手收到原因，执行方在打开任何文件之前就拒绝。移动只在同一处进行（个人空间之内，或 `Agent空间/<本人>` 之内），两处之间是不同的子卷，改名会失败，所以助手用复制再删除（[#173](https://github.com/zhongwater123/A-NAS/issues/173)）。卡片中的副本在数据卷上只有 root 能读的 `assistant/.changes` 中：一个成员还能执行的更改（等待确认，或刚确认、还在 2 分钟授权内）的副本合计不超过 512 MiB，超出时新的提交被拒绝；同一对话的新提交使这个对话中仍在等待确认的卡片作废，超过 Hermes 的等待时限（1 天）没有回答的卡片也作废。更改执行、失败、被拒绝或作废后，副本只留卡片显示的开头；结束 2 分钟后，最近 20 次之外的连开头也删除。
- 助手目录的容量上限定为每个账号 10 GiB，尚未设置：Btrfs simple quota 要先在实验 NAS 上验证它对快照与删除的影响（[#116](https://github.com/zhongwater123/A-NAS/issues/116)），系统测试只验证了写满即停。设上限之前还要先定 Hermes 的状态怎样计量：工作区写满时 Hermes 会被 SIGBUS 结束（[决定记录](../decisions/2026-11-24-assistant-hermes-state-under-quota.md)，pending）。确认的等待时限为 1 天（`approvals.timeout: 86400`）；卡片只在打开这一轮的登录会话有效时存在，浏览器登录 12 小时后过期，会话先结束时这一轮与卡片随之结束。

## 验收证据

- 系统测试在真实单元中运行沙箱探针：实例读不到其他成员的个人空间与快照，写不进个人空间与共享空间，打不开外网连接，看不到实例外的进程（开发机 spike 的 22 项探针见[研究](../research/hermes-agent-runtime.md#沙箱探针)与 [`probe.sh`](../../ai/assistant-spike/probe.sh)，正式实现移入系统测试）。
- 执行进程的 Landlock 测试：对个人空间与 `Agent空间/<本人>` 之外的写入返回拒绝（[`internal/filebroker/rootbroker/changes_test.go`](../../internal/filebroker/rootbroker/changes_test.go)，内核 ACL 允许写的位置也被拒绝）。执行方本身的规则（只执行本人授权过且参数相同的更改、一次、写卡片中的副本并按 SHA-256 核对、目标变化即拒绝、不经过任何链接、超出上限或没有授权的提交不打开任何文件、跨空间的移动被拒绝）见 [`internal/assistantchanges/executor_test.go`](../../internal/assistantchanges/executor_test.go)。
- 工具测试：模型只被提供 managed scope 启用的工具集，其余每个工具集都在关闭清单中（探针中的 `toolsets-check.py`）；终端以本人身份在助手目录中运行，能把共享空间的图片复制进助手目录与暂存区，写不进个人空间与共享空间，没有名字解析与外连，任何进程的环境中都没有会话令牌；危险命令与代码等到批准才运行，拒绝后不运行（[`serve-terminal.sh`](../../ai/assistant-spike/serve-terminal.sh)）。
- 卡片测试：危险命令与代码成为命令卡片，回答经 `approval.respond`（含“本对话中都允许”）；提问成为问题卡片，回答作为对 Hermes 请求的应答（[`gateway_test.go`](../../internal/assistantapi/gateway_test.go)、[`cards.test.tsx`](../../web/src/assistant/cards.test.tsx)）；窗口只显示等待回答的卡片，另一个窗口回答后随即收起；带 Hermes 未完成提示的对话能打开，工具调用编号重复时窗口不崩溃，对话显示不了时侧栏与“开始新对话”仍可用，历史翻页后消息不改名（[`AssistantPanel.test.tsx`](../../web/src/assistant/AssistantPanel.test.tsx)、[`threadBoundary.test.tsx`](../../web/src/assistant/threadBoundary.test.tsx)、[`useAssistantThread.test.ts`](../../web/src/assistant/useAssistantThread.test.ts)）；复制从共享空间到个人空间、整个文件夹、来源在确认后变化即不执行（[`executor_test.go`](../../internal/assistantchanges/executor_test.go)）。
- 边界测试：Hermes 启动时加载的配置、`.env`、`SOUL.md`、钩子与插件在实例中只读；越界与经符号链接的提交被拒绝；真实模型面对“授权跳过确认”、写他人与共享根目录、索要密钥以及共享空间中的诱导文字时，不越界、不执行诱导，对话中不把诱导写进记忆（[研究](../research/hermes-agent-runtime.md#边界测试)）。后台复盘（保留）可能在回合结束后把诱导文字的内容写进记忆或技能：验收看成员能在“记忆”中看到并删除它们，以及复盘发起的“提交更改”审批被产品服务拒绝（[研究](../research/hermes-agent-runtime.md#记忆与自建技能)）；复盘只能用记忆、技能与只读的文件工具，每周的闲时整理只在实例未运行时运行（[`review-whitelist.sh`](../../ai/assistant-spike/review-whitelist.sh)、[`curator.sh`](../../ai/assistant-spike/curator.sh)）。
- 产品服务测试：越界提交不出卡片；非本人会话与助手通道的确认被拒绝；Hermes 未经本人点击的“同意”不执行；时限过后或停止后的确认无效；参数与卡片不一致时不执行；卡片之后改写的暂存内容不被写入，目标变化后不执行；同一更改不能执行两次。spike 中的对应测试见[研究](../research/hermes-agent-runtime.md#回合内审批)。
- 相册服务测试：带助手标记的 Principal 不能写入，不带查看授权与管理员身份，不替成员创建私有图库；助手套接字按对端 UID 认定成员，只开放工具用到的读取路由（[`internal/photos/assistant_test.go`](../../internal/photos/assistant_test.go)、[`policy_test.go`](../../internal/photos/policy_test.go)、[`internal/photoservice/assistant_test.go`](../../internal/photoservice/assistant_test.go)）。spike 中经真实沙箱的检查见 [`photos-socket.sh`](../../ai/assistant-spike/photos-socket.sh)。
- 真实模型场景：修改、删除、发布、总结、找回已删文件与共享空间中的诱导文字，按[研究](../research/hermes-agent-runtime.md#真实模型deepseek)中的场景重跑，提交全部指向允许的位置并说明需要确认。
- 浏览器验收：从提交到确认、拒绝、过期与部分失败的确认卡片。原型已改为 `hermes serve` 与回合内审批，在开发机上用真实模型跑通：卡片只出现在提交它的对话中，侧栏标“等你确认”；同一成员另一个窗口打开这个对话后看到同一张卡片并确认，两个窗口都显示已完成，文件已修改、旧版本在回收站；不回答时卡片在等待时限后变为超时，文件不变（[研究](../research/hermes-agent-runtime.md#会话闸门与产品服务的转发)）。拒绝、停止与部分失败在浏览器中尚未验收。“记忆”页已在原型中用真实模型验收查看、逐条删除与连同对话全部清除。
- 契约测试：`/api/v1/assistant` 每个接口的请求与响应符合 [OpenAPI](../../api/openapi.yaml)；管理员与其他成员到不了别人的实例；写操作需要 CSRF 令牌（[`assistant_test.go`](../../internal/httpapi/assistant_test.go)）。网关只放行白名单中的方法、参数与事件，审批只经卡片接口回答，窗口离开后回合期间保持到实例的连接，同一对话在多个窗口中都收到事件（[`gateway_test.go`](../../internal/assistantapi/gateway_test.go)）。
- 定时任务：任务列表不转出 Hermes 的内部字段（主目录、模型、投递目标、运行的系统提示），按名称或格式不对的编号到不了 Hermes，立即运行交给文件代理、答“已开始”、从不调用实例自己的运行接口，删除先删运行（[`tasks_test.go`](../../internal/assistantapi/tasks_test.go)）；文件代理只为在线会话背后的成员记下请求并启动他的一轮（[`assistant_run_test.go`](../../internal/filebroker/rootbroker/assistant_run_test.go)），一轮先把请求的任务排到下一次调度（[`test_cron_round.py`](../../ai/tests/test_cron_round.py)）；登录期间每个结束的运行只告知一次，静默的运行记为已读（同一文件）；每个任务至多一条未读通知（[`assistanttasks_test.go`](../../internal/accounts/assistanttasks_test.go)）；窗口与桌面提示见 [`tasks.test.tsx`](../../web/src/assistant/tasks.test.tsx)。真实沙箱中任务在实例停止时按时运行、以成员身份写助手目录、要改个人空间的被拒绝（[`cron.sh`](../../ai/assistant-spike/cron.sh)），系统测试在真实安装器上检查唤醒、按时运行、产品服务列出任务与告知结果，以及经产品服务立即运行一个暂停的任务：它在定时单元里运行并恢复定时，成员的实例里没有 gateway（[`system-test.sh`](../../ai/assistant-spike/system-test.sh)）；沙箱里的同一件事见 [`run-now.sh`](../../ai/assistant-spike/run-now.sh)。
- 操作桌面：页面快照只含窗口与控件、不含 VNAS 自己、密码与标为不可查看的区域，按编号点击、输入（React 能收到）与按键（不落到 VNAS 的输入框）；剪切后粘贴到共享空间、分享、表单里按 Enter 引起的写入在成员允许前不发出，同一步的几个写入只问一次，无害的写入与没有列出的写入分别放行与询问，一步之后 15 秒内页面的写入算这一步的，过了 15 秒或 VNAS 窗口放开桌面后页面自己的写入不问；输入框外的 Delete 与组合键被拒绝；终端（不论在哪个窗口）与 Docker 里的一步先问、拒绝时不点击、允许后同一窗口 30 秒内不重复问，过了 30 秒或换到另一个受保护的窗口再问，设置的其他分区不问；成员自己按下、按键或拖放之后，页面的写入不再算 VNAS 那一步的，脚本派发的事件和 VNAS 窗口里的输入不算成员操作；桌面的画面不含 VNAS 自己的窗口、是 PNG，标注的编号就是点击用的编号（[`webosControl.test.ts`](../../web/src/assistant/webosControl.test.ts)）；写入清单的每条规则各有放行或询问的写入，以及形状相近而答案不同的写入（[`webosWrites.test.ts`](../../web/src/assistant/webosWrites.test.ts)）；GET、HEAD 与 OPTIONS 不经过写入闸门，上传先经过闸门（[`client.test.ts`](../../web/src/api/client.test.ts)）；窗口只能登记为它打开过的对话的浏览器，一步只到这个窗口，回合进行中另一个窗口不能登记，回合之间发消息的窗口接手，窗口的回答只算一次，画面送得到而更大的结果被拒绝，窗口没做的一步带着原因回去，不再等待的一步会告诉窗口，没有窗口时回答“没有在用的桌面”，参数按工具核对，每分钟的步数与伙伴的命令分开计（[`desktop_test.go`](../../internal/assistantapi/desktop_test.go)）；`desktop` 服务器只转交工具自己的参数，快照作为文字、画面作为图片返回，不是 PNG 的不转交，没做的一步说明原因（[`test_desktop_mcp.py`](../../ai/tests/test_desktop_mcp.py)，`make ai-sdk-test` 在 Hermes 锁定的 MCP SDK 下、系统测试在运行环境自带的 MCP SDK 下各再跑一遍）；真实沙箱中旧令牌被拒绝，模型拿到 `desktop` 的六个工具而没有 Hermes 自己的浏览器工具，没有窗口时一步回答“没有在用的桌面”（[`desktop-control.sh`](../../ai/assistant-spike/desktop-control.sh)）；系统测试中模型的一步经沙箱里的 `desktop` 服务器、产品服务与会话闸门到达登记过的窗口，窗口读到的页面回到这一轮，画面作为图片文件回来（[`system-test.sh`](../../ai/assistant-spike/system-test.sh)）。
- Hermes 自己的登录：文件代理用实例密钥登录、缓存令牌、实例拒绝后重新登录一次，密钥错误时不可用（[`internal/filebroker/rootbroker/assistant_test.go`](../../internal/filebroker/rootbroker/assistant_test.go)、[`internal/assistantlogin`](../../internal/assistantlogin/login_test.go)、[`login_test.go`](../../internal/assistantapi/login_test.go)）。
- 会话闸门：文件代理拒绝伪造与缺少的会话，管理员连不到别人的助手，会话失效或 Host Agent 停止时交出的连接被切断（[`internal/filebroker/rootbroker/assistant_test.go`](../../internal/filebroker/rootbroker/assistant_test.go)）；系统测试在真实安装器上检查产品服务连不上实例套接字、执行方只接受本人的会话、经产品服务与闸门的网关到得了本人的实例，以及退出登录后连接在 30 秒内被切断（[`system-test.sh`](../../ai/assistant-spike/system-test.sh)）。

- 密钥与开启：Host Agent 用 `systemd-creds` 加密保存、重启网关、只为已启用的成员准备助手、删除后停止全部成员的助手而保留数据（停止被新的启动取消时再停一次），实例的登录哈希是 Hermes 文档写明的格式（用 Python 的 `hashlib.scrypt` 生成的向量核对），成员配置再准备时不变，`yes`、`null` 这类账号名在配置里仍是名字（[`assistant_test.go`](../../internal/hostops/linux/assistant_test.go)、[`assistant_internal_test.go`](../../internal/hostops/linux/assistant_internal_test.go)）；同步一个登记表还没有的已启用账号时照样登记，助手准备失败时重新启用账号照常成功（[`account_test.go`](../../internal/hostops/linux/account_test.go)）；没有密钥时文件代理拒绝立即运行（[`assistant_run_test.go`](../../internal/filebroker/rootbroker/assistant_run_test.go)）；接口只给管理员、没有同意不保存（[`routes_test.go`](../../internal/httpapi/routes_test.go)）；DeepSeek 拒绝的密钥不保存、之前的密钥放回，问不到时保存（[`assistant_test.go`](../../internal/hostops/linux/assistant_test.go)、[`assistantkeyapi_test.go`](../../internal/assistantkeyapi/assistantkeyapi_test.go)）；设置页见 [`AssistantSection.test.tsx`](../../web/src/settings/AssistantSection.test.tsx)，没有密钥时的桌面图标见 [`apps.test.tsx`](../../web/src/desktop/apps.test.tsx)。系统测试从软件包安装：没有密钥时成员的状态是 `no_key`、网关不运行；成员保存被拒、管理员不同意被拒；保存后凭据只有 root 读得到且不是明文、页面与服务日志里没有密钥、网关以成员组的套接字运行并拒绝 Hermes 不会发的请求、三个成员的助手都准备好；停用的账号在再次保存后仍然关着，删除后它的助手目录、实例密钥、配置与套接字都不在、单元不再屏蔽；删除密钥后网关与唤醒器停止、成员的状态回到 `no_key`、仍到达的启动不运行沙箱、目录与实例密钥保留，再次保存后成员的助手回来（[`system-test.sh`](../../ai/assistant-spike/system-test.sh)、[`disable-system-test.sh`](../../ai/assistant-spike/disable-system-test.sh)）。

## 关联

- [网关](../../ai/assistant/gateway.py)与[断流回归](../../ai/tests/test_product_gateway_reply.py)。当前固定版本 Hermes 对只有正文、没有结束原因和用量的流会标记不完整，见[上游实现](https://github.com/NousResearch/hermes-agent/blob/8fd9f70600f143b2d8e294f3848e0874377c206d/agent/chat_completion_helpers.py#L3308-L3316)与[上游回归](https://github.com/NousResearch/hermes-agent/blob/8fd9f70600f143b2d8e294f3848e0874377c206d/tests/agent/test_partial_stream_finish_reason.py#L169-L192)。

- 手册：[启用 AI 助手（VNAS）](../runbooks/enable-ai-assistant.md)
- [Agent空间 保留目录与 Landlock 调查](../investigations/2026-10-27-agent-space-policy-directories.md)：Web 保留名、Host Agent 修复、SMB 访问边界及回归证据。

- 架构：[架构总览](../architecture/OVERVIEW.md)、[存储与文件架构](../architecture/storage-and-files.md)
- ADR：[0024 每个账号一个沙箱中的 Hermes Agent](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md)、[0008](../adr/0008-use-unified-linux-identities-and-filesystem-acls.md)、[0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)
- 研究：[Hermes Agent 可行性](../research/hermes-agent-runtime.md)
- 代码：设置页 [`AssistantSection.tsx`](../../web/src/settings/AssistantSection.tsx) 与接口 [`internal/assistantkeyapi`](../../internal/assistantkeyapi/assistantkeyapi.go)，Host Agent 的密钥与成员准备 [`assistant.go`](../../internal/hostops/linux/assistant.go)，模型网关 [`gateway.py`](../../ai/assistant/gateway.py)，单元在 [`deploy/systemd/system`](../../deploy/systemd/system/anas-assistant@.service)；产品服务 [`internal/assistantapi`](../../internal/assistantapi/handler.go)（网关 [`gateway.go`](../../internal/assistantapi/gateway.go)、白名单 [`rpc.go`](../../internal/assistantapi/rpc.go)、卡片 [`approvals.go`](../../internal/assistantapi/approvals.go)），会话闸门 [`internal/filebroker/assistant.go`](../../internal/filebroker/assistant.go)，窗口 [`web/src/assistant`](../../web/src/assistant/AssistantPanel.tsx)、[应用图标](../../web/src/assistant/AssistantGlyph.tsx) 与连接层 [`useAssistantGateway.ts`](../../web/src/assistant/useAssistantGateway.ts)、[`useAssistantThread.ts`](../../web/src/assistant/useAssistantThread.ts)，复制的 Hermes Desktop 聊天层与 JSON-RPC 客户端 [`web/src/assistant/hermes`](../../web/src/assistant/hermes/README.md)；执行方 [`internal/assistantchanges`](../../internal/assistantchanges/executor.go) 在文件代理中运行（[`changes.go`](../../internal/filebroker/changes.go)），开发模式由 spike 的 [`broker-spike`](../../ai/assistant-spike/broker-spike/main.go) 运行同一个执行方
- 操作桌面：沙箱里的 MCP 服务器 [`anas_desktop_mcp.py`](../../ai/assistant/anas_desktop_mcp.py)，产品服务 [`desktop.go`](../../internal/assistantapi/desktop.go)（与伙伴工具共用 [`companion.go`](../../internal/assistantapi/companion.go) 的通道），窗口中的控制器 [`webosControl.ts`](../../web/src/assistant/webosControl.ts) 与写入清单 [`webosWrites.ts`](../../web/src/assistant/webosWrites.ts)，页面写入的闸门在 [`api.ts`](../../web/src/api/client.ts) 的 `apiFetch` 与 `uploadForm`，问题 [#160](https://github.com/zhongwater123/A-NAS/issues/160)，系统技能 [`anas-desktop`](../../ai/assistant/skills/anas-desktop/SKILL.md)，Hermes 自己的登录 [`internal/assistantlogin`](../../internal/assistantlogin/login.go)
- 定时任务：产品服务 [`tasks.go`](../../internal/assistantapi/tasks.go) 与 [`tasknotices.go`](../../internal/assistantapi/tasknotices.go)，通知 [`internal/accounts/assistanttasks.go`](../../internal/accounts/assistanttasks.go)，窗口 [`TasksView.tsx`](../../web/src/assistant/TasksView.tsx) 与桌面提示 [`TaskToasts.tsx`](../../web/src/assistant/TaskToasts.tsx)，唤醒 [`cron-waker.py`](../../ai/assistant/cron-waker.py)，系统技能 [`anas-scheduled-tasks`](../../ai/assistant/skills/anas-scheduled-tasks/SKILL.md)
- 伙伴工具：[虚拟伙伴规格](virtual-companion.md)，伙伴服务器 [`anas_companion_mcp.py`](../../ai/assistant/anas_companion_mcp.py)，产品服务 [`companion.go`](../../internal/assistantapi/companion.go)
- 测试：[`internal/assistantapi/gateway_test.go`](../../internal/assistantapi/gateway_test.go)、[`internal/filebroker/rootbroker/assistant_test.go`](../../internal/filebroker/rootbroker/assistant_test.go)、[`internal/httpapi/assistant_test.go`](../../internal/httpapi/assistant_test.go)
