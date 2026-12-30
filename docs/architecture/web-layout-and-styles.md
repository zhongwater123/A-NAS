# Web 桌面布局与样式

[Web 桌面结构与约定](web-desktop.md)说明窗口和组件放在哪里。这里说明如何适配不同的窗口大小、输入方式和共享样式。

## 手机与触屏

家人用手机浏览器打开同一个桌面上传照片与视频（2026-11）。约定如下，新窗口照做：

- **外壳：** 宽度不超过 620px，或高度不超过 520px（手机横放；电脑上这么矮的窗口原本也会被切掉底部）时，外壳取消最小尺寸，系统栏移到底部，窗口铺满其余空间，不能最大化、拖动或缩放；反馈按钮和伙伴只在没有窗口时出现（窗口铺满屏幕，伙伴找不到空位，会停在角落盖住内容；伙伴这时的行为见[规格](../specs/virtual-companion.md#手机上有窗口时)）。条件只在 `ui/usePhoneLayout.ts` 定义一次：桌面在 `<main>` 上标 `data-phone`（有窗口时再标 `data-window-shown`），外壳、反馈与伙伴的样式（伙伴的 `behindWindow()` 也是）读这两个属性，渲染之外的代码（浮层的 `floatingArea`）用同一文件的 `phoneLayout()`。900px 的窄屏规则只在非手机布局下生效，两套规则不互相覆盖。
- **布局按窗口宽度：** 窗口用容器查询（或像相册那样按测得的宽度加类名）适应窄宽度，不读屏幕宽度。主要操作（例如相册的“上传”）在 360px 宽时仍要在第一行可见；放不下的次要控件换行或收起，不能被挤出窗口。
- **侧栏：** 带侧栏的窗口在手机布局下（`usePhoneLayout()`）不显示侧栏和开关它的按钮，侧栏里的入口改成顶栏下的一行，两边从同一个函数得到入口（相册的 `placeTabs()`：图库切换加“图库 · 相册 · AI 聚合 · 回收站”标签，放不下时横向滑动）；只起说明作用的卡片（如 AI 整理进度）不搬过去。窗口一打开就铺满，所以手机上没有最大化按钮。
- **触屏：** `lib/touch.ts` 在 `<html>` 上标 `data-touch`，样式写 `:root[data-touch]`，代码用 `touchScreen()`，两边不各写媒体查询；它还记录每次按下是手指还是鼠标（`lastPointerWasTouch()`，按键会清掉）。
- **手势：** 列表行用 `ui/rowGestures.ts`：鼠标单击选中、双击打开，手指点按就打开；能用鼠标拖动的行在触屏上不拖动（会抢走长按和滚动）。长按是 `contextmenu`，打开行菜单或进入多选，之后点按增减所选。安卓、Windows、ChromeOS 的浏览器长按自带 `contextmenu`，iOS Safari 没有，由只在 iOS 上加载的 `lib/longPress.ts` 补上并吞掉随后的那次点击。框选只给鼠标；只在悬停时出现的控件在触屏上要么常显，要么不接收点按。回收站的行菜单用 radix 的 `ContextMenu`（它自带触屏长按）；文件管理的行菜单还是手写的，迁移见 #672。查看照片的横滑用 `lib/swipe.ts` 的同一条阈值。
- **输入框：** iOS Safari 遇到小于 16px 的输入框会在聚焦时放大整页，桌面不滚动，页面就停在被裁切的样子。`installTouchInput` 只在 iOS 上给 viewport 加 `maximum-scale=1`：聚焦不再放大，双指缩放仍可用；其他设备保持窗口自己的字号。
- **选择文件：** 临时创建的 `<input type=file>` 要放进页面再点（`lib/pickedFiles.ts` 的 `chooseFiles`），否则 iOS Safari 可能不报告用户选了什么。选好之后，iPhone 要先把 iCloud 里的照片下载下来、可能还要转格式，才交给页面；这段时间选择器一直留在屏幕上，页面收不到任何消息，也盖不过它。相册在触屏上等页面重新可见或拿回焦点时才开始显示“正在读取所选的照片和视频…”（iPad 的选择器是弹出框，不能一打开就显示），`chooseFiles` 的 `onClosed`（文件交来或取消时）结束它；不支持 `cancel` 事件的旧浏览器取消后什么也不报，回到页面 10 秒内文件没来就不再显示；选择器打开 2 分钟后页面还没回来过，就不再等（iPadOS 16.4 以下点弹出框外面关掉它时，页面既不失焦也不隐藏，否则之后从别的应用切回来会凭空显示正在读取）。说明 iCloud 的那句提示只在 iOS 上出现。
- **上传：** 相册的[单个文件](../../web/src/photos/uploads.tsx)交给[传输中心](../../web/src/transfers/store.ts)排队，遵循共享并发上限。Live Photo 配对文件由相册同时传两组。等待中的照片显示由 `photos/previews.ts` 一张一张画出的小图（长边 320px；PNG 画成 PNG，保留透明，其余画成 JPEG），不同时解码原图：一张 1200 万像素的照片解码后约 48 MB，几十张一起解码会卡住手机。配对上传的进度每隔至少 250 毫秒刷新一次，完成时立即刷新。面板的“正在上传 3/20 张”按一轮计数（`useUploads` 的 `run`：从队列空闲后第一次加入算起，传完的也算；这一轮有过视频就按“项”计，列表里留着的、不属于这一轮的视频不算），不按列表剩下几项：相册、AI 聚合等视图传完一张就从列表移走。上传中又选了一批时，面板保留这一轮的进度，另起一行显示“正在读取新选的照片和视频…”。触屏上上传时提示不要离开页面、不要锁屏：手机会暂停后台网页，局域网的 HTTP 页面也用不了屏幕常亮。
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
  - 窗口的基础规则即使用 `:where()` 把优先级降到 0，也能覆盖 `ui` 层的普通声明。共享部件必须保留的颜色与字体放在层外，见 [modal](../../web/src/ui/modal.module.css) 和 [feedback](../../web/src/ui/feedback.module.css)。同在层外时再比较优先级，打平时后加载的规则生效。[相册](../../web/src/photos/styles/shell.css)用 `:where(.ph-app) :where(button, input)` 让控件能自行指定字体和颜色，`.ph-app button` 只设置指针。
  - 例外：带 `!important` 的声明按相反的层顺序比较，不要用它覆盖 `ui/` 的规则。
- **不跨功能借用：** 两个功能需要同样的外观时，把部件与样式移进 `ui/`，不要导入另一个功能的样式文件。功能要调整 `ui/` 部件时，传 `className` 或设置部件读取的 CSS 变量，不要在自己的模块里选择部件的类。
- **居中的浮层写明宽度：** 用 `left: 50%` 加 `translateX(-50%)` 居中时，同时写 `width: max-content; max-width: calc(100% - <边距>)`。不写宽度时它最多只有容器的一半宽，手机上一句提示会折成几行。
- **检查：** 改动样式或懒加载后，在 Fake 预览栈中逐窗口核对外观（[fake-preview](../../.agents/skills/fake-preview/SKILL.md)）。

### 拆分已有样式

- 独立组件可以用独立模块。多个分区共用局部类、组合选择器或依赖覆盖顺序时，保留一个 `*.module.css` 入口，按原顺序 `@import` 普通 CSS，见[设置](../../web/src/settings/settings.module.css)。拆成独立模块会让同名局部类得到不同的标识。
- 先查动态类名、传入的 `className` 和第三方组件的接口，再判断规则是否无用。例如[评分状态](../../web/src/scoring/Admin.tsx)按状态拼类名，[头像裁剪框](../../web/src/settings/AvatarDialog.tsx)用 `cropAreaClassName` 传入局部类。确实需要选择外部类时，明确标记 `:global(...)`。
- 对照两次构建的导出与级联，按 [Web 测试约定](../../web/AGENTS.md)复测导入的样式。在浏览器中检查受影响控件的计算样式和可操作性，覆盖容器断点及其相邻宽度，涉及动画时再检查减少动态效果的设置。

### 令牌

[`styles/tokens.css`](../../web/src/styles/tokens.css) 的 `:root` 定义整个桌面共用的值：

- 颜色：文字、次要文字、分隔线、表面、强调色与状态色。危险色只有一个，即 `--color-danger`。
- 阴影、圆角、间距与字体。

规则：

- 新写的样式只引用令牌；已有规则中的原始值，改到那条规则时换成令牌；
- 危险色只写 `var(--color-danger)`（深色背景上写 `var(--color-danger-on-dark)`），不写它的色值；
- 应用的调色板变量写在该应用的根元素上，取值与令牌相同时直接引用令牌（如 `--set-danger: var(--color-danger)`）；
- 新增一个值之前，先看已有令牌能否满足。

## 关联

- [手机布局条件](../../web/src/ui/usePhoneLayout.ts)、[触屏输入](../../web/src/lib/touch.ts)、[文件选择](../../web/src/photos/usePlaceUploads.ts)
- [类名导出配置](../../web/vite.config.ts)、[全局样式入口](../../web/src/styles/index.css)
