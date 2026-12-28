# Web 桌面结构与约定

Web 桌面是 `web/` 下的 React + TypeScript 单页应用（[ADR 0003](../adr/0003-use-react-typescript-for-web-desktop.md)），由 Vite 构建后嵌入产品二进制。本页写代码放在哪里、样式与数据怎样组织；产品接口的契约与生成见[本地环境](../development/api-contract.md#接口契约)，检查命令见[静态检查](../development/testing.md#静态检查)。

## 目录

`web/src` 的根目录只放入口与生成文件，其余代码都在下面的目录中：

| 位置 | 内容 |
|---|---|
| `main.tsx`、`App.tsx` | 入口：根错误边界，登录与桌面之间的切换 |
| `api.generated.ts`、`api.validators.generated.ts`、`<领域>.validators.generated.ts` | `make api` 由契约生成，不手改 |
| `styles/` | 全局样式：`index.css` 声明层顺序并引入其余文件；`tokens.css` 是[令牌](#令牌)；`base.css` 是重置；`utilities.css` 是各窗口共用、尚未做成 `ui/` 组件的几个类；`touch.css` 是触屏上长按不弹系统菜单、点按不闪高亮（[手机与触屏](#手机与触屏)） |
| `api/` | `client.ts`：生成客户端的封装，包括请求、`APIError`、CSRF、写入闸门与带进度的上传；`errorMessages.ts`：错误码到文案的表（[规格](../specs/web-errors-and-time.md)） |
| `desktop/` | 桌面外壳：窗口注册表 `apps.tsx`、窗口状态、`AppWindow`、程序坞、系统快捷栏、状态栏、桌面图标、通知、壁纸与屏保；外壳读取的接口在 `desktop/api.ts`，样式在 `desktop.module.css`（开机画面与根错误边界的兜底页也用它） |
| 功能目录 | 每个应用窗口一个目录：`files`、`trash`、`settings`、`appcenter`、`docker`、`media`、`music`、`photos`、`backup`、`transfers`、`shares`、`assistant`、`family`、`todos`（家庭待办，另有外壳上的待办提醒）、`scoring`（可移除模块照片打分，模块未安装时不显示）、`workspace`（共享工作区，管理员加入的成员才显示；隔离框架里的辅助脚本在 `workspace/frame/`，由 `vite.frame.config.ts` 单独构建）；设置窗口的分区在 `settings/` 下（如 `settings/logs`、`settings/taskmanager`）；桌面上的 `feedback` |
| 领域目录 | 不是窗口的领域：`auth`（登录与会话，登录画面的样式在 `auth.module.css`）、`people`（各账号的名字与头像）、`boot`（开机画面） |
| `ui/` | 不认识任何功能的共享组件、钩子与样式：窗口内的对话框与提示（`feedback`）、家庭中心、待办、工作区与音乐共用的表单对话框（`modal`，挂到调用方给出的容器里）、做不可撤销的事之前在窗口里问一句的对话框（`windowAlert`，焦点从“取消”开始，样式由功能给出，与 `modal` 共用 Escape 的归属判断）、列表行末的“更多操作”菜单（`RowMenu`）、按钮旁打开的卡片（`Popover`）与选项菜单（`Menu`，两者共用 `floating.module.css` 的卡片样式）、各功能留在桌面上的提示（`DeskNotice`，桌面把它们上下排开）、文件查看器的外框（`viewer`）、备份中心与回收站共用的工作区部件（`workspace`）、存进 localStorage 的状态（`useStoredState`）、窗口最小化时停止轮询（`useWindowShown`）、每两秒读一次的快照（`useSnapshot`，状态栏与任务管理器用，窗口最小化时不读）与图表要的历史（`useHistory`）、桌面是否按手机布局（`usePhoneLayout`）、列表行的点按与双击（`rowGestures`）、按需加载组件（`lazyCode`）。从功能移来的部件暂时保留原来的类名前缀 |
| `lib/` | 不依赖 React 与接口的函数：容量、时间、纯日期与人民币金额的格式化，文件名与类型、剪贴板、读取拖入或选择的文件、只在窗口的滚动区内滚到某一项（`scroll`）、手指与鼠标的区分（`touch`；iOS 的长按 `longPress` 与开发用的 `touchSimulator` 按需加载）、输入法的选词按键（`keys`）、照片横滑的阈值（`swipe`）、页面是否开在本机屏幕上、屏保是否盖住页面（`localConsole`） |
| `test/` | 测试基础设施：按领域的请求处理器、测试数据与渲染帮助函数 |
| `assets/` | 静态图片 |

第二个网页入口是 `web/workspace.html`（`src/workspace/tab.tsx`）：共享工作区的一个页面单独占一个浏览器标签页，`internal/webui` 在 `/workspace/{pageId}` 返回它。它只加载这个页面要的代码，不加载桌面，也不计入首屏体积（[共享工作区技术设计](shared-workspace.md#页面的标签页)）。

功能目录内部：

- `api.ts` 写本功能的接口调用，全部经 `api/client.ts` 的 `client`，类型取自 `api.generated.ts`；
- 窗口组件由 `desktop/apps.tsx` 懒加载；
- 样式是本目录的 `*.module.css`：一个功能可以只有一个模块，也可以按组件拆分；
- 测试与被测代码放在一起。

依赖只朝一个方向：`lib` ← `ui` ← 功能 ← `desktop` ← `App`。

- 一个功能可以使用另一个功能的 `api.ts`、模型与它为别人导出的组件，例如文件管理用备份中心的历史版本对话框；
- 不能使用另一个功能的样式与内部部件。两个功能都要用的部件移进 `ui/`。

## 窗口

- **注册：** 每个内置应用在 `desktop/apps.tsx` 中登记标题、图标、初始位置、启动器条目与窗口内容。
- **懒加载：** 窗口组件一律用 `ui/lazyCode.ts` 的 `lazyCode()` 加载，首次打开时才下载代码与样式。图标随外壳一起加载，桌面与程序坞不必等窗口的代码。外壳上只在用到时才出现的大部件也这样加载，例如分享的发送对话框。
- **渲染：** 窗口几何与窗口内容分开。
  - 拖动与缩放时，按下的标题栏或缩放角捕获指针（pointer capture），窗口自己跟随指针，松开后才告诉桌面；浏览器取消这次按压时窗口回到原处。
  - 窗口内容是 `memo` 组件。桌面给它的上下文 `WindowContext` 只放很少变化的东西，所以拖动、缩放与切换焦点不会重新渲染其他窗口。
  - 主机状态每次轮询都是新的。它与设置窗口的分区、存储计划的存放处一起放在 `SettingsStateContext` 中，只有设置窗口因它们重新渲染。
  - 存储计划从生成到执行完由 `settings/storagePlan.ts` 的 `StoragePlanStore` 管。它随设置窗口加载，实例放在桌面给的 `StoragePlanSlot` 里。每轮执行用一个 TanStack Query 观察器跟踪，同一时刻只读一次：关闭设置窗口后计划与查询继续，桌面关闭（退出登录、换账号）时结束。
- **最大化与全屏：** 标题栏的最大化只在页面内放大窗口，留出快捷栏与程序坞。在 `apps.tsx` 中登记了 `fullscreen` 的应用（照片打分）没有这种最大化：标题栏的按钮与双击改为浏览器全屏窗口内容；应用自己的全屏入口经 `useWindowFullscreen()` 用同一个开关、读同一个状态（`desktop/windowFullscreen.ts`），两边始终一致。
- **打开与跳转：** 窗口之间只通过桌面的 `open(id, intent)` 通信，意图的类型在 `WindowIntentPayloads` 中，例如文件管理的某个文件夹、相册的某张照片。窗口按对象身份比较意图：每次请求都是新对象，所以再次请求同一个地方仍会生效。窗口处理完后把它处理的那个意图交给 `onIntentHandled(intent)`；桌面只在这个意图仍是最新的时才清除，所以晚到的旧请求不会抹掉新请求。被新请求取代的旧请求不交回。
- **跳转不丢输入：** 桌面提示或别的窗口让已打开的窗口跳到别处时，不经过关闭窗口时“放弃未保存的内容”那一步。新增或改动跳转时，列出窗口里所有没提交的输入，逐项决定保留、等待还是询问，并测试正在输入时收到跳转。
- **出错：** 错误边界来自 react-error-boundary。
  - 每个窗口有自己的边界，“重新打开”只重新挂载这一个窗口；
  - 窗口的代码没有下载下来时（`lazyCode` 的 `CodeMissing`），窗口请用户重新载入页面：React 在页面存活期间一直记住这次失败，设备更新后页面引用的旧文件也已不存在；
  - 窗口之外的桌面部件（快捷栏、图标、状态栏、程序坞、通知与提示）与开机画面各有边界，出错时只有它自己消失；
  - 根边界兜底；`createRoot` 的 `onUncaughtError` 处理连兜底页都显示不了的情况。

## 界面设计与文案

维护者对界面的要求，来自历次改版中接受与否决的设计（2026-10 至 2026-11）：

- **一次到位：** 新界面或改版从第一版起就有统一的视觉体系（字号层级、间距、颜色令牌、图标）、按任务设计的交互（破坏性操作用向导，行菜单与窗口内对话框代替成排的按钮或 `window.prompt`）和真实的空、加载与出错状态；交付前在 Fake 预览里截图检查。沿用旧面板的小字号与描边按钮去做结构合并，不算完成。
- **风格：** 内容优先，一个强调色，清晰的字号层级。渐变横幅、彩色药丸标签、按类型着色的标签、白底阴影卡片堆叠被否决过，读起来像 SaaS 模板。
- **文案只写事实与操作：** 不用口癖、比喻、口号和抒情的空状态；空状态一行字加操作。标题下不加说明行；解释规则或实现的文字不放在界面上，写进代码注释与规格。保留的是状态、数据、操作后果，以及不可逆磁盘操作的警告和规格要求的提示。
- **少让用户做选择：** 没有风险时不加确认步骤，也不让用户理解额外的选项，例如回收站一键恢复，只有同名冲突才弹窗。
- **维护者批评的元素直接删掉：** 不保留为兜底或空状态；想保留其中一部分时先问。
- **具体要求附带笼统的风格评价（如“AI 味”）时，** 先只做具体的修改；更大的改版先提出来，再动手。
- **`.desktop-shell` 的尺寸与横向溢出**（最小宽度 760px，overflow hidden）是为本地 DIY 屏幕定的：布局问题改单个窗口，不动它。手机是唯一的例外，见下节。

## 手机与触屏

家人用手机浏览器打开同一个桌面上传照片与视频（2026-11）。约定如下，新窗口照做：

- **外壳：** 宽度不超过 620px，或高度不超过 520px（手机横放；电脑上这么矮的窗口原本也会被切掉底部）时，外壳取消最小尺寸，系统栏移到底部，窗口铺满其余空间，不能最大化、拖动或缩放；反馈按钮和伙伴只在没有窗口时出现（窗口铺满屏幕，伙伴找不到空位，会停在角落盖住内容；伙伴这时的行为见[规格](../specs/virtual-companion.md#手机上有窗口时)）。条件只在 `ui/usePhoneLayout.ts` 定义一次：桌面在 `<main>` 上标 `data-phone`（有窗口时再标 `data-window-shown`），外壳、反馈与伙伴的样式（伙伴的 `behindWindow()` 也是）读这两个属性，渲染之外的代码（浮层的 `floatingArea`）用同一文件的 `phoneLayout()`。900px 的窄屏规则只在非手机布局下生效，两套规则不互相覆盖。
- **布局按窗口宽度：** 窗口用容器查询（或像相册那样按测得的宽度加类名）适应窄宽度，不读屏幕宽度。主要操作（例如相册的“上传”）在 360px 宽时仍要在第一行可见；放不下的次要控件换行或收起，不能被挤出窗口。
- **侧栏：** 带侧栏的窗口在手机布局下（`usePhoneLayout()`）不显示侧栏和开关它的按钮，侧栏里的入口改成顶栏下的一行，两边从同一个函数得到入口（相册的 `placeTabs()`：图库切换加“图库 · 相册 · AI 聚合 · 回收站”标签，放不下时横向滑动）；只起说明作用的卡片（如 AI 整理进度）不搬过去。窗口一打开就铺满，所以手机上没有最大化按钮。
- **触屏：** `lib/touch.ts` 在 `<html>` 上标 `data-touch`，样式写 `:root[data-touch]`，代码用 `touchScreen()`，两边不各写媒体查询；它还记录每次按下是手指还是鼠标（`lastPointerWasTouch()`，按键会清掉）。
- **手势：** 列表行用 `ui/rowGestures.ts`：鼠标单击选中、双击打开，手指点按就打开；能用鼠标拖动的行在触屏上不拖动（会抢走长按和滚动）。长按是 `contextmenu`，打开行菜单或进入多选，之后点按增减所选。安卓、Windows、ChromeOS 的浏览器长按自带 `contextmenu`，iOS Safari 没有，由只在 iOS 上加载的 `lib/longPress.ts` 补上并吞掉随后的那次点击。框选只给鼠标；只在悬停时出现的控件在触屏上要么常显，要么不接收点按。回收站的行菜单用 radix 的 `ContextMenu`（它自带触屏长按）；文件管理的行菜单还是手写的，迁移见 #672。查看照片的横滑用 `lib/swipe.ts` 的同一条阈值。
- **输入框：** iOS Safari 遇到小于 16px 的输入框会在聚焦时放大整页，桌面不滚动，页面就停在被裁切的样子。`installTouchInput` 只在 iOS 上给 viewport 加 `maximum-scale=1`：聚焦不再放大，双指缩放仍可用；其他设备保持窗口自己的字号。
- **选择文件：** 临时创建的 `<input type=file>` 要放进页面再点（`lib/pickedFiles.ts` 的 `chooseFiles`），否则 iOS Safari 可能不报告用户选了什么。选好之后，iPhone 要先把 iCloud 里的照片下载下来、可能还要转格式，才交给页面；这段时间选择器一直留在屏幕上，页面收不到任何消息，也盖不过它。相册在触屏上等页面重新可见或拿回焦点时才开始显示“正在读取所选的照片和视频…”（iPad 的选择器是弹出框，不能一打开就显示），`chooseFiles` 的 `onClosed`（文件交来或取消时）结束它；不支持 `cancel` 事件的旧浏览器取消后什么也不报，回到页面 10 秒内文件没来就不再显示；选择器打开 2 分钟后页面还没回来过，就不再等（iPadOS 16.4 以下点弹出框外面关掉它时，页面既不失焦也不隐藏，否则之后从别的应用切回来会凭空显示正在读取）。说明 iCloud 的那句提示只在 iOS 上出现。
- **上传：** 相册的上传队列（`photos/uploads.tsx`）同时传 2 个，选多少张都排进队列。等待中的照片显示由 `photos/previews.ts` 一张一张画出的小图（长边 320px；PNG 画成 PNG，保留透明，其余画成 JPEG），不同时解码原图：一张 1200 万像素的照片解码后约 48 MB，几十张一起解码会卡住手机。进度每秒最多刷新 4 次。面板的“正在上传 3/20 张”按一轮计数（`useUploads` 的 `run`：从队列空闲后第一次加入算起，传完的也算；这一轮有过视频就按“项”计，列表里留着的、不属于这一轮的视频不算），不按列表剩下几项：相册、AI 聚合等视图传完一张就从列表移走。上传中又选了一批时，面板保留这一轮的进度，另起一行显示“正在读取新选的照片和视频…”。触屏上上传时提示不要离开页面、不要锁屏：手机会暂停后台网页，局域网的 HTTP 页面也用不了屏幕常亮。
- **检查：** 开发服务器上的 `/phone.html` 按几种手机浏览器的可视区并排嵌入桌面，横竖屏可切换；它的“触屏”开关让桌面以 `?touch` 载入，开发构建因此加载 `lib/touchSimulator.ts`：标上 `data-touch`，鼠标点击按点按、按住半秒按长按处理。设备的构建不含这个模块。逐个窗口确认没有控件超出窗口、主要操作可点；真机至少各看一次 iPhone Safari 与安卓 Chrome。

## 样式

### 方案

- **组件样式：** 用 CSS Modules（`*.module.css`）。类名在构建时加上哈希，一个功能的规则不会作用到另一个功能。
  - 代码以 `styles.camelCase` 引用 `.kebab-case` 的类（`localsConvention: "camelCase"`）。
  - 运行时才知道的修饰类按原名取，取不到时为空：`` styles[`tone-${tone}`] ?? "" ``。
  - 组件接受调用方的 `className` 时原样拼上，不经自己的模块转换。
  - 按类查找元素时，用模块里的名字拼选择器（`` `.${styles.phTile}` ``）；跨功能的钩子用 `data-` 属性，例如窗口的 `data-window-id`。
- **全局样式：** 只有 `styles/` 中的层顺序、重置、令牌与几个通用类，以及第三方样式（xterm）。通用类是主按钮 `.primary`、加载圈 `.loader`、旋转图标 `.spinning` 与 `.sr-only`；#268 把它们做成 `ui/` 组件后删除。
- **层：** 层的顺序只在 `styles/index.css` 中声明一次：`@layer base, ui;`。
  - `base`：重置与页面默认值；
  - `ui`：`ui/` 的模块与 `styles/utilities.css`；
  - 功能的模块不进任何层，因此总是覆盖 `ui/` 与全局样式，结果与样式表的加载顺序无关；
  - 所以窗口自己的基础规则（如 `:where(.ws-app) :where(button, input) { font: inherit; color: inherit }`）也压过 `ui/` 部件里的同名属性，不管选择器多具体。`ui/` 部件在窗口里也必须保持的颜色与字体（深色按钮上的白字、提示里的操作色）写在层外，像 `ui/modal.module.css` 与 `ui/feedback.module.css` 那样。层外的规则还要压过窗口的基础规则：多数窗口的基础规则用 `:where()` 写，优先级为 0；相册的 `.ph-app button, .ph-app input` 是一个类加一个元素，所以 `ui/feedback` 层外的规则都比它更具体，打平时结果会取决于哪个样式表后加载；
  - 例外：带 `!important` 的声明按相反的层顺序比较，不要用它覆盖 `ui/` 的规则。
- **不跨功能借用：** 两个功能需要同样的外观时，把部件与样式移进 `ui/`，不要导入另一个功能的样式文件。功能要调整 `ui/` 部件时，传 `className` 或设置部件读取的 CSS 变量，不要在自己的模块里选择部件的类。
- **居中的浮层写明宽度：** 用 `left: 50%` 加 `translateX(-50%)` 居中时，同时写 `width: max-content; max-width: calc(100% - <边距>)`。不写宽度时它最多只有容器的一半宽，手机上一句提示会折成几行。
- **检查：** 改动样式或懒加载后，在 Fake 预览栈中逐窗口核对外观（[fake-preview](../../.agents/skills/fake-preview/SKILL.md)）。

### 令牌

[`styles/tokens.css`](../../web/src/styles/tokens.css) 的 `:root` 定义整个桌面共用的值：

- 颜色：文字、次要文字、分隔线、表面、强调色与状态色。危险色只有一个，即 `--color-danger`。
- 阴影、圆角、间距与字体。

规则：

- 新写的样式只引用令牌；已有规则中的原始值，改到那条规则时换成令牌；
- 危险色只写 `var(--color-danger)`（深色背景上写 `var(--color-danger-on-dark)`），不写它的色值；
- 应用的调色板变量写在该应用的根元素上，取值与令牌相同时直接引用令牌（如 `--set-danger: var(--color-danger)`）；
- 新增一个值之前，先看已有令牌能否满足。

## 数据获取

- 接口调用写在各功能的 `api.ts` 中。
- 数据获取迁移到 TanStack Query（[#271](https://github.com/zhongwater123/A-NAS/issues/271)）：
  - 查询键按领域划分；
  - 请求用 `signal` 取消；
  - 窗口不可见时停止轮询。
- 迁移完成前，新代码不要再为接口数据手写缓存、去重与轮询；一次计算内部的临时查表不在此列。

## 界面基础组件

- 对话框、菜单、提示与悬浮卡片使用 Radix（`radix-ui` 已是依赖），封装后放在 `ui/` 中（[#268](https://github.com/zhongwater123/A-NAS/issues/268)）。
- 功能不再自己实现焦点约束、Esc 与方向键。
- 焦点可能在输入框中时，按键处理在响应 Enter、Esc 或方向键之前，先用 `lib/keys.ts` 的 `composing` 排除输入法的选词按键。否则用拼音选词时按下的 Enter 会提交、Esc 会关闭或取消。

## 格式化

- 容量：`lib/bytes.ts`（[容量单位](../specs/size-units.md)）。
- 时间：`lib/time.ts`，基于 `Intl`。
- 纯日期（只有 `YYYY-MM-DD`、没有时刻的值，如截止日、出生日）：也在 `lib/time.ts`，按本地日历日解析与计算相差几天。不要写 `new Date("YYYY-MM-DD")`，它按 UTC 零点解析，与本地零点差几个小时，算相差天数时可能差一天。
- 金额：只有人民币，接口按分传；`lib/money.ts` 用 `Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" })` 显示。
- 错误文案：`api/errorMessages.ts`（[规格](../specs/web-errors-and-time.md)）。
- 空间的名称（共享空间、个人空间）：`lib/spaces.ts` 的 `spaceLabel`。功能只在它上面加自己的部分，例如文件管理的“只读查看 · 成员”。
- 不在功能中另写格式化函数。

## 测试

- 用 Vitest 与 Testing Library。
- **请求：** 由 MSW 拦截。
  - 处理器用 openapi-msw 按契约的路径与类型编写，放在 `test/handlers/<领域>.ts`，路径或响应形状不对时类型检查失败；
  - 共用的处理器在 [`test/server.ts`](../../web/src/test/server.ts)，各领域的在 [`test/handlers/`](../../web/src/test/handlers/)；外壳自己发出的请求由 `handlers/shell.ts` 默认回答；
  - 未处理的请求让测试失败：MSW 3 的 `onUnhandledFrame` 只让这次请求失败，页面会接住它，所以 [`test/setup.ts`](../../web/src/test/setup.ts) 记下这些请求，在 `afterEach` 中抛出；
  - 契约没有写的响应（例如服务端会给出而契约没列的状态码）用 `untyped`，并在注释中说明原因。
- **渲染：**
  - 窗口的用例直接渲染该窗口组件；
  - `App.test.tsx` 只测外壳：登录、桌面、窗口管理与跨窗口跳转。
- **查询元素：** 按角色与可访问名称，不按类名；CSS Modules 的类名带哈希。
- **等待：** `findBy…` 只等到元素出现。不是点击或按键直接引起的显示（懒加载的代码到达、请求返回），React 在之后的任务里才运行它的 effect，所以 effect 里做的事（移动焦点、滚动）用 `waitFor` 等，不在 `findBy…` 返回后立刻断言（[调查](../investigations/2026-11-30-feedback-focus-after-lazy-panel.md)）。

## 包体积

`npm run build`（`make web-build`）在构建后用 size-limit 检查首屏要下载的 JavaScript 与 CSS，按 Brotli 压缩后计算。上限写在 [`web/.size-limit.js`](../../web/.size-limit.js) 中，超过即构建失败。

- 计入的文件从 Vite 的 manifest（`.vite/manifest.json`）读出：`index.html` 加载的块、它们导入的块、这些块的样式，以及响应校验函数的块。
- 响应校验函数是单独的块，页面一开始就在第一个请求旁下载它，所以也计入：第一个请求（设置状态）就要校验。下载失败时，等它的响应失败，下一个响应重新下载。
- 窗口的代码不计入：首次打开时才加载。[窗口栏](../../web/src/desktop/WindowDock.tsx)在首次开窗后加载预览，下载期间或失败时仍可最小化、切换和恢复窗口。伙伴的[菜单](../../web/src/companion/CompanionMenu.tsx)等到右键、长按或菜单键触发才加载，避免在桌面空闲时又带入预览共用的定位代码。
- [传输队列](../../web/src/transfers/store.ts)常驻，首次有可发送的文件才加载上传引擎。文件在等待时仍可暂停、取消。加载完成后按当前账号和队列重新调度，失败的文件可以重试。
- 外壳一开始就显示的部件不导入窗口的样式模块，否则整个窗口的样式进入首屏；它们用自己的小模块，例如 `transfers/notices.module.css`、`shares/toasts.module.css`。问题反馈在首屏只有按钮（`feedback/feedbackButton.module.css`），面板第一次打开时才加载；屏保只在本机屏幕上加载，桌面与共享页面的标签页都是（`desktop/DeviceScreenSaver.tsx`）。
- 只有每次访问都需要的内容才能让上限上调，并在 PR 中写明原因。
- JavaScript 上限 2026-10-30 从 170 kB 放宽到 200 kB，给桌面外壳留出余量（[决定](../decisions/2026-10-30-desktop-js-budget.md)）。

### 查看 PR 的体积变化

涉及 Web 构建输入的 PR 在 Project checks 的摘要里显示基线与试合并版本的 Brotli 字节变化和文件数。[对照脚本](../../scripts/compare-web-js.sh)复用本轮构建，只重建基线。包清单和锁文件相同时复用依赖。已有两份产物时，也可在仓库根运行 `node web/first-load-report.js 基线产物目录 internal/webui/dist`。

[摘要](../../web/first-load-report.js)与构建上限共用[清单遍历](../../web/first-load.js)。第一行按预算计量，另列入口、校验器与其余共享代码。空桌面加入家庭和待办提醒，启用伙伴再加入空闲期加载的卡片。两种场景只观察，不设门禁，不含剪辑提醒、本机屏保、接口和媒体资源。动态入口调整后用浏览器冷启动核对实际请求，并同步场景清单。每次访问的实际传输量还取决于代理协商的压缩格式和浏览器缓存。

## 关联

- [ADR 0003：Web 桌面技术决策](../adr/0003-use-react-typescript-for-web-desktop.md)
- [架构总览](OVERVIEW.md)
- [Web 错误提示与时间格式](../specs/web-errors-and-time.md)
- [窗口注册表](../../web/src/desktop/apps.tsx)、[窗口状态](../../web/src/desktop/windows.ts)
- [接口客户端](../../web/src/api/client.ts)
- Issue [#195](https://github.com/zhongwater123/A-NAS/issues/195)、[#274](https://github.com/zhongwater123/A-NAS/issues/274)、[#275](https://github.com/zhongwater123/A-NAS/issues/275)
