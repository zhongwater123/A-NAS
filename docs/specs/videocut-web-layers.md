# 剪辑中心网页的 MVVM 分层

状态：implemented（六步随 PR [#1273](https://github.com/zhongwater123/A-NAS/pull/1273) 于 2026-12-21 合入；第 5 步（播放引擎移出 `app/`）与第 6 步都是 2026-12-18 架构负责人在前面几步做完后加的）
更新时间：2026-12-18

功能 issue [#1272](https://github.com/zhongwater123/A-NAS/issues/1272)，审核人 ReparoOculus（2026-12-18 用户指定），开发 PR 由审核人再审一次。不拆实施子票（用户 2026-12-18 定：能不拆就不拆）：全部工作由 #1272 跟踪，按“方案”最后一节的六步写成提交。

**结论**：成员看到的行为不变。改完后，提示文案与界面组件只在 View 一侧，请求、缓存、冲突重读、轮询与播放引擎收进新的 `model/`，`app/` 只剩页面状态、命令与事件，以及对 `model/` 的薄绑定，并按屏幕分：开始页、准备页、成片页各一个 ViewModel，几屏共用的在 `app/shell/`；依赖方向写成 Oxlint 规则，越层引用在 `make check` 里失败。分头开发的人改一块界面不必读数据逻辑，改数据逻辑不必碰文案，各层能单独测。

## 目标

剪辑中心网页（`web/src/videocut/`）按 MVVM 重新分层，目标结构由剪辑中心的架构负责人在讨论架构图时定下：

- **View**：`VideoCutPanel.tsx` 与 `screens/`。只订阅 ViewModel 的状态和事件、调用命令；由它决定怎么显示，比如事件用 toast 显示。
- **`ui/` 单独成一层（UI 组件库）**：显示组件、`Toast`/`Banner` 提示服务、`ui/messages/` 文案。只被 View 使用，不引用 `app/`、`api/` 和 `model/`。
- **ViewModel = `app/`**：页面状态（如 `useCutStore`）、命令、事件。命令负责加锁 → 调 model → 解锁、重放、更新选中状态 → 发出事件。`app/` 不再 import `ui/`。
- **新增 Model 层 `model/`**：请求包装、TanStack Query 的查询键与缓存、轮询、修订号冲突时重读等与界面无关的数据逻辑。只返回结果、更新数据，不回调界面，不引用 React 组件和 `ui/`。`api/`（客户端与生成的类型）、`lib/`（纯函数）、`mocks/`（MSW 替身）仍在 Model 这一侧。
- 以上依赖方向写成 `no-restricted-imports`，`make check` 时检查。

用户说这两天没人会动 `web/src/videocut/app/`，所以一次做完全部迁移，不只做样板。

## 非目标

- 不改任何行为：页面、文案、提示的时机与次数、请求与轮询都不变。
- 服务端 Go 与 Python 不动。
- 不改 `ui/` 组件的外观与 API。起草时这里还有一条“不按页面拆 `app/features.ts`”：第 6 步按屏幕拆了它，为什么改见 D3。
- 剪辑中心以外的网页不跟着改。

## 现状与前提

基线：`origin/videocut-center` 的 `f4fcbb72`（2026-12-18）。下面的数字都在这个提交上核对过。

- **`app/` 引用 `ui/`**：9 个文件——`album`、`cutStore`、`editor`、`events`、`features`、`localFootage`、`media`、`parts`、`player`，用的是 `ui/Toast`、`ui/Banner` 与 `ui/messages`。ViewModel 自己弹 toast、拼文案，还把文案当数据传：`cutStore` 的 `refusal` 答一句话，`useUploadStall` 答一句话，助手对话里失败的一条存的是句子，`album` 把文案塞进 `UploadStopped` 再一路传到提示条。
- **`app/` 引用接口文件夹**：16 个文件。13 个取值：`album`（相册的 `photos/api` 与传输中心）、`cutStore`、`editor`、`features`、`importTracking`、`localFootage`、`localImport`、`media`、`network`（只用 `APIError` 判断错误）、`notices`、`track`、`venusUpload`、`works`，共约 4000 行，其中大的是 `localImport.ts` 890 行、`features.ts` 782 行、`venusUpload.ts` 556 行、`track.ts` 516 行；3 个只取类型：`events`、`parts`、`player`（897 行）。请求、TanStack Query 的键与缓存、冲突处理和锁、提示写在同一个函数里，`useEditor` 是典型。
- **View 越过 ViewModel**：`ui/VideoCutNotices.tsx` 引用 `app/notices`（`ui/` 依赖了 `app/`）；`screens/cut/InPoint.tsx` 直接用 `useQueryClient` 与 `keys` 读查询缓存；页面直接引用桌面级单例模块 `localImport`、`venusUpload` 的类型与辅助函数，`screens/start/ImportPanel.tsx` 用 `works.ts` 的 `limitText` 取错误文案。`app/features.ts` 还直接订阅传输中心的 `transferStore`（`useUploadingHere`、`useUploadStall`）。
- **提示调用**：`app/` 的产品文件里有 32 处 `toast(`、`banner.show`/`hide` 与 `host.toast` 调用，另有 2 处调用 `downloadTold`（它里面的那一处 `toast(` 已算在 32 处里），逐处见“事件”一节的对照表。
- **已有的检查**：`web/.oxlintrc.json` 已经限制 `src/videocut/lib/**` 与 `src/videocut/screens/**`、`src/videocut/ui/**` 只能从 `api/` 文件夹取类型（`no-restricted-imports`，#639、#690）。`app/` 与 `ui/` 之间、View 与 `app/` 的哪部分之间没有规则。
- **开着的 PR 改同一批文件**：[#1271](https://github.com/zhongwater123/A-NAS/pull/1271) 改 `app/player.ts`（2026-12-18 已合入 `videocut-center`，本 PR 已合并它，见“风险”一节），[#1102](https://github.com/zhongwater123/A-NAS/pull/1102) 改 `app/localImport.ts`。
- **公共代码**（按[剪辑中心分支与公共代码](../development/videocut-center-branch.md)分类）：开发会改到 `web/src/videocut/` 以外的两个文件，其余都在剪辑中心代码里。
  - `web/.oxlintrc.json`：改 `src/videocut/...` 的两条 override、新增几条。分类表的检查命令会列为“改了已有行”。改的这几行本身是剪辑中心挂上去的登记（#639、#690 加的），`main` 上没有 `videocut` 的任何规则，也就没法单独提主干 PR；按“登记”留在 `videocut-center`，请审核人确认。
  - `web/src/desktop/Desktop.tsx`：懒加载 `VideoCutNotices` 的一行改路径（见 D2）。同上，这一行只在 `videocut-center` 上有，`main` 的 `Desktop.tsx` 没有剪辑中心；按“登记”处理，请审核人确认。

## 方案

整体结构、页面与插槽、资源分级见[剪辑中心技术设计](../architecture/videocut-center.md#venus-改版的网页结构)；本规格落地时，那里的“代码结构”与“Venus 改版的网页结构”改写成下面的分层。“怎么做”写在本文里，不另拆技术设计。

### 目标分层

| 层 | 目录 | 管什么 | 不能做什么 |
|---|---|---|---|
| View | `VideoCutPanel.tsx`、`VideoCutNotices.tsx`、`Announcer.tsx`（都在 `web/src/videocut/` 根上）、`screens/` | 订阅 ViewModel 的状态与事件、调用命令；决定怎么显示，比如哪个事件用 toast、哪个用提示条、说哪句话 | 引用 `model/`、调接口、读写查询缓存 |
| UI 组件库 | `ui/` | 显示组件（`ActionButton`、`ConfirmDialog`、`Empty`、`Slot` 等）、`Toast`/`Banner` 提示服务、`ui/messages/` 文案、错误文案的入口 `ui/errors.ts` | 引用 `app/`、`model/`、接口文件夹（`ui/errors.ts` 例外，见下） |
| ViewModel | `app/`（第 6 步起按屏幕分文件夹，见“每屏一个 ViewModel”） | 页面状态（`useCutStore`、导航、窗口是否显示）、命令（加锁 → 调 model → 解锁、重放、更新选中 → 发出事件）、事件、绑定 `model/` 定义的查询与命令的 hook | 引用 `ui/`、写文案、从接口文件夹取值（类型可以）；发请求（`fetch`）、写引擎类、用计时器（拖动悬停这类交互状态的除外，见下） |
| Model | `model/`（新增）、`api/`、`lib/`、`mocks/` | `model/`：请求包装、查询键、查询与变更选项、缓存的读写、修订号冲突时重读、桌面级的上传与本机导入、埋点的发送、浏览器里记住的东西、成片的播放引擎（`model/player.ts`） | 回调界面、引用 React 与 TanStack Query 的 hook、引用 `ui/`、`app/`、`screens/` |

依赖方向：View → `ui/`、`app/`、`lib/`；`app/` → `model/`、`lib/`、接口文件夹的类型；`model/` → `api/`、站点的 `src/api/`、`lib/`、相册与传输中心的客户端；`lib/` 只是纯函数，谁都能用，规则不变。

几条具体约定：

- **`model/` 不用 React**：它导出普通函数、对象和 TanStack Query 的查询选项与变更选项（`queryOptions`、`mutationOptions`），带缓存的操作收 `QueryClient` 参数。`useQuery`、`useMutation` 这些 hook 只在 `app/` 里调；轮询间隔依赖窗口是否显示（`useShown`），由 `app/` 算好传进去。这样 `model/` 的测试不用渲染组件。
- **`app/` 是薄的**（第 5 步，架构负责人 2026-12-18 定）：`app/` 只绑定 `model/` 定义的查询与命令。`useQuery`、`useMutation` 作为薄绑定留在 `app/`，这样 `model/` 永远不依赖 React。`app/` 里没有 `fetch`，没有引擎类，除拖动时悬停翻段（`app/cut/drag.ts`）这类交互状态的计时器外没有计时器。所以成片的播放引擎 `FilmPlayer`（逐帧的 `requestAnimationFrame` 循环、等画面的计时器、音画同步）在 `model/player.ts`，`app/cut/player.ts` 只剩 `usePlayer`、`usePlayerView`、`usePlayerMedia`、`useFollowSelection` 几个薄 hook。`FilmPlayer` 读写页面状态只经 `model/player.ts` 自己的小接口 `PlayheadStore`（播放头、当前段落、是否在拖、刷新次数与订阅），`app/cut/cutStore.tsx` 的 `CutStore` 按结构满足它，`model/` 不引用 `app/`。怎么检查见“依赖规则”。
- **单例在 `model/`**：桌面级的 `venusUpload`、`localImport` 本来就是普通对象，带 `subscribe`/`getSnapshot`，不收 `toast`，原样搬进 `model/`，`app/` 用 `useSyncExternalStore` 订阅。传输中心 `transferStore` 的订阅（今天 `app/features.ts` 的 `useUploadingHere`、`useUploadStall` 直接订阅它）也挪进 `model/uploads.ts`。今天带宿主、会弹 toast 的只有页面级的 `footage`（`app/localFootage.ts`，由成片页的 `useFootageHost` 绑定 `workId`、`QueryClient`、`toast` 与 `place` 回调），它的拆法见“逐文件迁移”。
- **错误**：`model/errors.ts` 把请求的失败拆成数据 `Failure = { code?: string; status?: number; message?: string; cause: unknown }`。`app/` 不再 `instanceof APIError`，按 `code`、`status` 分支；事件里带的也是 `Failure`。View 经 `ui/errors.ts` 说话：要分支的（422 的上限 `limitText`、`edit_refused` 用服务端的原话）读 `status`、`code`、`message`；其余把 `cause` 交给站点的 `errorText` 取通用文案（断网、401、5xx 的说法都在它里面，不另抄一份）。`ui/errors.ts` 是 `ui/` 里唯一引用站点 `src/api/errorMessages.ts` 的文件；后者是错误码与规则的文案表，自己引用 `APIError` 和账号、文件名、网络设置的规则文案，不发请求。
- **View 需要的纯函数由 `app/` 转出**：帧、缩略图、配乐的地址（`frameURL` 等）、本机文件的键（`projectFileKey`）、记住的上一首歌这类，`app/` 原样再导出，View 的引用路径不变。只转出纯函数和类型，不转出单例、请求函数和查询键。
- **测试只多放行 `model/`**：组件测试要给 `model/` 放替身（如今的 `vi.mock("../../app/album")` 会变成 `model/album`），所以 `screens/` 的测试可以引用 `model/`；其余规则（包括 #690 定下的“只从接口文件夹取类型”）对测试照旧适用。写法见“依赖规则”。

### 事件

ViewModel 要告诉成员的事，不再自己弹 toast，而是发一个**事件**：一个只有数据、没有文案的对象。代码里叫 `Announcement`，免得和埋点的 `PageEvent`（`app/track.ts`）、桌面提示的 `VideoCutNotice` 混淆。

```ts
// app/announce.ts
export type Announcement =
  // 镜头操作做成了（PRD A.3 有那一句的才发）：替换、删除、移动、段落互换、放入、撤销、重做
  | { kind: "edited"; edit: "replace" | "remove" | "move_shot" | "reorder_parts" | "place" | "place_uploaded" | "undo" | "redo"; slot?: number; to?: number }
  | { kind: "unfilled"; count: number }          // 段落互换后有槽从别处补
  | { kind: "anchorsLeftOut"; count: number }
  | { kind: "nothingToUndo" } | { kind: "nothingToRedo" }
  | { kind: "refused"; reason: Refusal }         // 锁住了：busy | sample | readOnly | notMade
  | { kind: "failed"; failure: Failure }         // 请求被拒：View 用 ui/errors.ts 说（edit_refused 用服务端原话）
  | { kind: "generated" } | { kind: "fewAssets" } | { kind: "skipped"; count: number }
  | { kind: "exported"; workId: string; size?: number }                       // View 加“点此下载”，调 app 的 downloadFilm
  | { kind: "exportFailed"; reason: ExportFailureReason; retries: number; retry: () => void }
  | { kind: "refreshed" }
  | { kind: "resumeSelectionChanged" } | { kind: "resumeNeedsOriginal" }
  | { kind: "filesSkipped"; format: number; tooLarge: number; overLimit: number; unreadable: number; skipped: number }
  | { kind: "removeFailed"; tooLate: boolean }
  | { kind: "footageInterrupted" } | { kind: "footageKept"; slot: number }
  | { kind: "playTrouble"; trouble: "song" | "picture" };
```

下表是基线上 `app/` 产品文件里全部的提示调用（`toast(`、`banner.show`/`hide`、`downloadTold(`、`host.toast`）与迁移后的去处，第 1 步逐行勾掉，当作验收清单；表外不许再有。

| 现在的位置 | 说什么 | 迁移后 |
|---|---|---|
| `editor.ts:79` | 镜头操作做成了（`done`，替换、删除、移动、段落互换、放入、撤销、重做） | `edited` |
| `editor.ts:85`、`:86` | 段落互换后补的槽、没放进的锚点 | `unfilled`、`anchorsLeftOut` |
| `editor.ts:138`、`:139` | 没有可撤销、可重做的 | `nothingToUndo`、`nothingToRedo` |
| `cutStore.tsx:151` | 锁住时的原因 | `refused` |
| `cutStore.tsx:160` | 改动失败（`edit_refused` 用服务端原话） | `failed` |
| `events.ts:33`、`:34`、`:36` | 生成完成、素材少、跳过的段数 | `generated`、`fewAssets`、`skipped` |
| `events.ts:45`、`features.ts:705`、`media.ts:28` | 导出完成，带“点此下载” | `exported`；`downloadTold` 删掉 |
| `events.ts:56`、`:57`、`:59` | 上传卡住的提示条：显示、撤下、离开作品时撤下 | 不是事件：View 组件 `UploadStallBanner`（见下） |
| `events.ts:80` | 导出失败，带“重试” | `exportFailed`，仍由成片页的 `useExportFailure` 发（见下） |
| `features.ts:144` | `useSay` 包的请求被拒 | `failed` |
| `features.ts:362`、`:365` | 续传时选的文件变了、要原文件，或其他失败 | `resumeSelectionChanged`、`resumeNeedsOriginal`、`failed` |
| `features.ts:372`–`:376` | 加文件时跳过的格式、过大、超上限、读不了、跳过 | `filesSkipped`（View 按非零的字段各说一句，顺序照旧） |
| `features.ts:447` | 移除文件太晚或失败 | `removeFailed` |
| `features.ts:656`、`:715` | 助手评分失败、开始导出失败 | `failed` |
| `features.ts:767` | 已刷新 | `refreshed` |
| `localFootage.ts:148`、`:175` | 本机素材上传中断、槽改过没放 | `footageInterrupted`、`footageKept` |
| `localFootage.ts:206`、`:232` | 交给项目被拒、分析失败跳过 | `failed`、`skipped`（`count: 1`） |
| `player.ts:870` | 配乐或画面多次加载失败 | `playTrouble` |

- **谁发**：`app/` 的命令与状态监听。`useWorkEvents`（项目状态变化时只做一次的事）改名 `useWorkAnnouncements`，照旧只在外壳挂一份；它算出要说什么，自己不弹。`useExportFailure` 留在成片页（`CutPage` 的 `CutProvider` 下面）：它的“重试”要经 `useExport` 走页面锁，离开成片页就没有 `useCutStore`，不能并进外壳；它改为发 `exportFailed`。两者都放在 `app/workAnnouncements.ts`。
- **谁显示**：新的 `Announcer.tsx`（View，挂在 `VideoCutPanel` 的 `ToastProvider` 与 `BannerProvider` 里面），按 `kind` 决定说 `ui/messages/` 的哪一句、动作按钮叫什么。它用 `switch` 穷举 `kind`，漏了一种类型检查就失败。
- **提示条不走事件**：上传卡住的提示条是跟着作品的状态，不是一次性的事：换作品、离开时要撤下，事件表达不了“撤下”，面板级的 `Announcer` 也不知道当前是哪个作品。今天 `app/events.ts` 的 `useUploadStallBanner` 改成根上的 View 组件 `UploadStallBanner.tsx`，收 `workId`，仍挂在 `VideoCutPanel` 的 `WorkRoute` 里，读 `app/` 的 `useUploadStall(workId)`（改答 `{ held: Hold } | { failure: UploadFailure } | undefined`），显示与撤下照旧由它调 `useBanner`。
- **动作**：toast 上的按钮是命令。“重试”需要那次导出的上下文，所以 `exportFailed` 直接带一个 `retry` 命令；“点此下载”只要作品 ID，由 View 调 `app/` 的 `downloadFilm`。按钮的文字、显示多久（今天有动作的 6 秒、没有的 1.8 秒）仍归 `ui/Toast`。
- **通道**：每个剪辑窗口一条，和 `QueryClient` 一起建在 `VideoCutPanel` 里，经 context 给 `app/`：`useAnnounce()` 拿到发送函数，`Announcer` 用 `useAnnouncements(listener)` 订阅。没有订阅者时先排队，`Announcer` 挂上后依次送出，免得挂载那一刻发的事件丢掉。
- **页面自己说的话不动**：页面上直接调 `useToast`、`useBanner` 的 27 处本来就在 View 里（比如导入面板的“没能建作品”），照旧。
- **文案变成代码的几处**：`refusal` 答 `Refusal`；助手对话里失败的一条存 `{ failed: "timeout" | "searchUnavailable" | "failed" }`；`UploadStopped` 带原因 `"noLibrary" | "canceled" | "failed"` 与服务端给的原文；`partName` 挪到 `screens/cut/partName.ts`；`limitText` 挪到 `ui/errors.ts`。`ui/messages/` 的键一个不删，只是改由 View 引用（`messages.test.ts` 照旧查键名不重复）。

### 样板：拆 `useEditor`

先拆 `app/editor.ts`，像 M7-1 的 `screens/cut/ThisShot.tsx` 给页面做样板那样，给其余 hook 做样板。

**`model/timeline.ts`**（新）：

```ts
export function timelineQuery(workId: string): QueryOptions<Timeline>;     // 今天 features.ts 的 useTimeline 的键与 queryFn
export function candidatesQuery(workId: string, slot: number): QueryOptions<Candidate[]>;
// 缓存里时间线的修订号；还没读到时答 undefined。
export function timelineRevision(client: QueryClient, workId: string): number | undefined;
// 缓存里某一镜此刻的样子（调用时读，不是渲染时）；没有时答 undefined。
export function shotNow(client: QueryClient, workId: string, slot: number): Shot | undefined;
// 在给定的修订号上发一次镜头操作、撤销或重做：成功后把服务端答的时间线写进缓存、
// 清空候选让它后台重读，答这条时间线。被拒时先做数据上的善后再原样抛出：
// 修订号冲突就重读时间线，冲突或 edit_refused 就清空候选。
export async function changeTimeline(client: QueryClient, workId: string, revision: number, change: Edit | "undo" | "redo"): Promise<Timeline>;
```

**`app/editor.ts`**（留下的）：`useEditor` 已有的返回值（`replace`、`remove`、`setInPoint`、`moveShot`、`reorderParts`、`place`、`placeUploaded`、`undo`、`redo`、`undoByKey`、`redoByKey`、`canUndo`、`canRedo`、`busy`、`locked`）只增不改，新增 `shotNow(slot)`（见下）。每个操作的顺序与今天（`app/editor.ts:68`–`70`）相同：

1. 用 `timelineRevision` 取修订号；没读到就答 `false` 返回，不加锁、不发事件（今天导出中、时间线还没读到时按 Ctrl+Z 不说话，按钮也不闪）；
2. 经 `useLocked` 加锁，锁住时发 `refused`；
3. 调 `changeTimeline`；
4. 成功：写本次打开的撤销记录（`history`），把播放头与当前段落移到第一个改动的镜头，发 `edited`（段落互换另发 `unfilled`、`anchorsLeftOut`），记埋点 `trackShot`；
5. 被拒：按 `Failure` 的 `code` 清撤销记录（冲突清空、`nothing_to_undo`/`nothing_to_redo` 各清一边），发 `failed`；
6. 解锁（`useLocked` 负责）。

`useLocked` 留在 `app/cutStore.tsx`，同样改为发 `refused`、`failed`。拆完 `editor.ts` 不再引用 `ui/`，也不从接口文件夹取值。

**`shotNow(slot)`**：`screens/cut/InPoint.tsx:112` 在异步的 `send()` 里、等别的编辑结束之后才读缓存，要的是那一刻这一镜放的是什么：方向键调入点停顿期间这一镜被删掉、替换或撤销了，旧素材的入点就不能发到补进来的新素材上（#980 的评审）。所以 `useEditor` 给的是调用时读缓存的函数（包 `model/` 的 `shotNow`），不是渲染时的值；`InPoint.tsx` 用它代替 `useQueryClient` 与 `keys`，判断不变。

### 逐文件迁移

这张表是前五步的去向，路径是当时平铺的 `app/`；第 6 步再把留在 `app/` 的文件分进屏幕文件夹，见下一节。“留在 `app/`”的文件，导出的 hook 与函数只增不改；“搬进 `model/`”的，`app/` 用到它们的地方改引用路径，View 用到的纯函数由 `app/` 转出。测试文件随产品文件一起搬。

| 现文件（行数） | 去向 | 要改的 |
|---|---|---|
| `album.ts`（187） | `model/album.ts` | `UploadStopped` 带原因码；传输中心的批次名由 `app/` 传入（D1） |
| `cutStore.tsx`（187） | 留在 `app/` | `refusal` 答原因码；`useLocked` 发事件；本次打开的 ID 用 `model/` 转出的 `requestKey` |
| `drag.ts`（90） | 留在 `app/` | 不改 |
| `editor.ts`（145） | 拆成 `model/timeline.ts` + `app/editor.ts` | 见上一节 |
| `events.ts`（82） | `useWorkEvents`、`useExportFailure` 进 `app/workAnnouncements.ts`；`useUploadStallBanner` 成为根上的 View 组件 `UploadStallBanner.tsx` | `useWorkEvents` 改名 `useWorkAnnouncements`、仍挂外壳；`useExportFailure` 仍挂成片页；两者只发事件。提示条组件仍挂 `WorkRoute` |
| `features.ts`（782） | 留在 `app/`，数据部分搬进 `model/` | 查询选项（曲库、时间线、歌的段落、候选、已导入素材）进 `model/timeline.ts`、`model/prepare.ts`；设置与配乐的两条队列、`preparationSettled`、勾选的乐观更新（变更选项）进 `model/prepare.ts`；助手的请求、预热、30 秒超时进 `model/assistant.ts`；导出与重试的请求进 `model/export.ts`；`useUploadingHere`、`useUploadStall` 对 `venusUpload` 与传输中心 `transferStore` 的订阅进 `model/uploads.ts`，`app/` 只订阅它。hook 名与签名只增不改；`useSay` 改发 `failed`；`venusUpload.setAlbum(photoAlbum)` 的组装挪进 `model/` |
| `importTracking.ts`（120） | `model/importTracking.ts` | 不改 |
| `lastSong.ts`（37） | `model/lastSong.ts` | `app/` 转出给 `screens/prepare/Settings.tsx` |
| `localFootage.ts`（308） | 拆成 `model/footage.ts` + `app/localFootage.ts` | 今天的 `footage` 是页面级的，`useFootageHost` 绑一个带 `workId`、`QueryClient`、`toast`、`place` 的宿主（`:236` 的 `bind`）。拆开后 `model/footage.ts` 只管一段素材的上传（同一个文件几个槽共用一次上传，最后一个放手的取消）与交给项目（`addFootage`），每段答一个 promise：交给项目后给 `assetId`，中断或被拒给原因（被拒带 `Failure`）；它不收 `toast` 和 `place`，另给按已导入素材判断分析结果的纯函数。等待的槽、等锁空闲、槽被改过就不放、断网中断与串行放入留在 `app/localFootage.ts`：拿到 `assetId` 后由它调 `useEditor` 的 `placeUploaded`，并发 `footageInterrupted`、`footageKept`、`failed`、`skipped`。分析中轮询已导入素材也留在 `app/`（`useFootageHost` 的 `useQuery` 用 `model/` 的 `importedQuery`）：起草时写成 `model/` 轮询，实现时改回和窗口里其他轮询一样由 `app/` 的 hook 做，hook 只在 `app/`，时机与今天相同 |
| `localImport.ts`（890） | `model/localImport.ts`，`useEntryOf` 留在 app 的 `app/localFiles.ts` | 不再引用 `app/resources`（并发池挪走，见 `resources.ts`）；`app/localFiles.ts` 转出 `projectFileKey`、`ListEmptied` 与类型。起草时写的是留在同名的 `app/localImport.ts`：那样 git 不把旧文件认作搬走，#1102 合进来会在 `app/localImport.ts` 冲突；改名后 `git merge-tree` 试合 #1102 无冲突，代价是 4 个页面改引用路径 |
| `media.ts`（52） | 地址进 `model/media.ts`，`downloadFilm` 留在 `app/media.ts` | 删 `downloadTold`，改发 `exported`；`app/media.ts` 转出地址函数 |
| `nav.tsx`（19）、`shown.ts`（9）、`shortcuts.ts`（100） | 留在 `app/` | 不改 |
| `network.ts`（63） | 留在 `app/` | 改用 `Failure` 判断错误 |
| `notices.ts`（68） | 查询选项进 `model/notices.ts`，hook 留在 `app/` | `ui/VideoCutNotices.tsx` 搬到根上的 `VideoCutNotices.tsx`（D2） |
| `parts.ts`（16） | `screens/cut/partName.ts` | 它只拼文案 |
| `player.ts`（897） | 第 5 步拆开：`FilmPlayer` 与它的常量进 `model/player.ts`；纯函数 `shotIndexAt`、`shotAt`、`rateOf`、`sourceAt` 与 `SLOWEST` 进 `lib/shots.ts`；`usePlayer`、`usePlayerView`、`usePlayerMedia`、`useFollowSelection` 与 `PictureWait` 留在 `app/player.ts` | 播放出错改发事件（第 1 步）。`FilmPlayer` 改收 `PlayheadStore`，不再引用 `app/cutStore`；页面的 `shotAt` 改从 `lib/shots.ts` 取。只测引擎的测试（今天在 `screens/cut/Player.test.tsx` 里直接 `new FilmPlayer`）随它搬进 `model/player.test.ts`，不渲染组件。前四步起草时写的是整个文件留在 `app/`，第 5 步改了 |
| `resources.ts`（171） | 留在 `app/`，`pool`、`importPool` 进 `model/pool.ts`；第 5 步 `releaseMedia` 进 `model/media.ts`，`useObjectURL` 的共享计数与延迟撤销进 `model/objectURL.ts` | `model/localImport.ts` 要用并发池，不能引用 `app/`；播放引擎要用 `releaseMedia`；对象地址的撤销等一轮再做，是计时器，按第 5 步的规则不留在 `app/`，`useObjectURL` 只剩订阅 |
| `told.ts`（42） | `model/told.ts` | `app/` 转出给 `screens/cut/Making.tsx` |
| `track.ts`（516） | 发送与排队进 `model/track.ts`，`useTracking` 留在 `app/track.ts` | `app/` 转出 `trackPick` 给页面 |
| `venusUpload.ts`（556） | `model/venusUpload.ts` | 失败原因改成原因码 |
| `works.ts`（122） | 查询键、`selected`、`selectionKey` 与请求进 `model/works.ts`，`Poll`、`useWorks`、`useWork`、`useRemoveWork`、`useSetWork` 留在 `app/` | `limitText` 挪到 `ui/errors.ts` |

View 一侧要改的只有这几处（另有 `app/localFiles.ts` 的 4 个页面，见上表）：`screens/cut/InPoint.tsx` 不再读查询缓存，改用 `useEditor` 新给的 `shotNow(slot)`（调用时读，见“样板”）；`screens/start/ImportPanel.tsx` 的 `limitText` 改从 `ui/errors.ts` 取；用 `partName` 的 4 个页面改引用路径；`VideoCutPanel.tsx` 挂上 `Announcer` 与事件通道。三个直接包 `ToastProvider` 的组件测试（`Player`、`ThisShot`、`Export`）改用一个公共的 `VenusProviders`，它和 `VideoCutPanel` 用的是同一套。

### 每屏一个 ViewModel（第 6 步）

前五步做完，`app/` 仍按部件切：页面状态在 `cutStore`，镜头操作在 `editor`，其余在 585 行的 `features.ts`（`app/` 内外 30 个文件引用它，含测试）。每个页面自己从好几处拼出要用的东西，成片页的 `CutPage.tsx` 要从 `app/` 的 9 个文件取。第 6 步改成每屏一个 ViewModel，页面只从它和几屏共用的外壳取（架构负责人 2026-12-18 定）。只搬家和重新分组，不改行为。

目标结构（每个文件夹的 `index.ts` 是它唯一的入口）：

```text
app/
  shell/    几屏共用：事件通道 announce、导航 nav、窗口是否显示 shown、桌面提示 notices、作品 works、
            本机文件 localFiles、资源 resources、地址与下载 media、上传 uploads、网络中断 network、NAS 选片 nas、示例视频 example、
            曲库与开始生成 making、问题反馈 feedback、请求被拒时说一声的 say、只做一次的事 workAnnouncements
  start/    开始页：作品列表 works，体验示例 example，screen.tsx
  prepare/  准备页：文件与勾选 files，设置与记住的上一首歌 settings，screen.tsx
  cut/      成片页：页面状态 cutStore、editor、player、drag、shortcuts、localFootage、track，
            查询 film，助手 assistant，导出 export，刷新 refresh，screen.tsx
  thin.test.ts
```

`features.ts` 拆完删掉。只转一手的 `told.ts`、`lastSong.ts` 也删掉：`Making.tsx` 要的“告诉过没有”、`Settings.tsx` 要的上一首歌改由屏幕对象给。

**入口**：每屏的 `index.ts` 导出一个 provider 组件和一个 hook。页面根挂一次 provider，provider 建好这一屏的对象放进 context；屏幕里的任何组件（页面根也一样）调 hook 取它。

| 屏幕 | provider | hook | 对象 |
|---|---|---|---|
| 开始页 | `<StartScreen>` | `useStartScreen()` | `list`（作品列表：去掉示例与已离开的上传草稿，按修改时间排序）、`removeWork` |
| 准备页 | `<PrepareScreen work>` | `usePrepareScreen()` | `work`、`selection`（勾选、星标）、`settings`（设置、导入配乐、上一首歌的读与记）、`generate`（开始生成）、`importing`、`paused`（是否还在读文件、是否暂停）、`missingSelected`、`missingSelectedNow`（本标签页缺几个要上传的原片） |
| 成片页 | `<CutScreen workId store>` | `useCutScreen()` | `workId`、`store`（页面状态 `CutStore`）、`editor`、`player`（播放、暂停、定位到镜头、重试画面）、`assistant`（发送、评分）、`exporting`、`refresh`、`offline`、`feedback`、`making`（生成中与生成失败用的重试、回去准备、本标签页是否在上传、`tell`） |

- **按功能分组**（`editor`、`player` 这样的名字），不分成 `{ state, commands }`：一个组件通常只用一两组，按功能找比按“是状态还是命令”找直接；一组里的状态和命令本来一起用（`editor.canUndo` 与 `editor.undo`）。
- **作品只给 provider 一次**，hook 不收参数：一屏里只有一个作品。简报写的是 `usePrepareScreen(workId)`、`useCutScreen(workId)`，参数挪到了 provider 上。
- **子组件经屏幕的 context 取，不经 props**：成片页的树深（`ShotTrack.tsx` 514 行，里面还有卡片与槽），逐层传 props 要改每个组件的签名；单独渲染一个组件的测试也只要换一个 provider。三屏都这样。
- **对象里不放的**：每秒变很多次的状态和带组件自己参数的订阅。放进对象，provider 一变整页就跟着重画，播放头每帧都变。它们是同一个入口导出的读取 hook，由用它的组件自己订阅：成片页的 `useCut(select)`（页面状态的一片）、`useTimeline`、`useSongStructure`、`useCandidates(slot)`、`useImported(poll)`、`usePlayerView`、`usePlayerMedia`、`useAssistantWarm`、`useLocalFootage`、`useFootageHost`、`useTurnWhileDragging`、`useShortcuts`；准备页的 `useProjectFiles(work)`（读文件的进度）；外壳的 `useUpload(work)`（上传的进度，准备页与生成中的成片页都用）、`useLocalFiles`、`useWorks`、`useWork`、`useCatalog`、`usePreview`、`useObjectURL`、`useNav`。
- **成片页只做一次的事**（埋点、导出失败的提示、助手对话随页面离开、让助手的模型保持运行、选中镜头时移动播放头）由页面根调 `useStudioPage(work)`，不放进 provider：只渲染一个组件的测试不该跑它们。Venus v1.12 的成片页不随选中镜头移动播放头，也不在导出页以外提示导出失败；`useCutPage(work)` 另加这两样，只供旧成片页的测试（`LegacyCutPage.tsx`）使用。
- **重画**：对象一变，取它的组件就重画。今天的 `CutPage` 已经订阅 `useEditor`、`usePlayer`、`useOffline`、`useRefresh`，它一重画整页都重画，所以成片页多出来的只有助手发送中这一处；准备页多了勾选与设置保存中的重画。成员看到的不变。
- **`cutStore`、`track` 放 `cut/`**：简报把它们列进外壳，但只有成片页用：页面状态只在成片页建，页面埋点只由成片页挂。放进外壳等于让另两屏也能取，屏幕的边界就虚了。几屏都用的 `useGenerate`（准备页开始生成、成片页生成失败时重试）、`useCatalog`、`useFeedback`、`useUploadingHere` 在外壳。

**边界**：`screens/<页>/**`（测试也算）只从 `app/<页>` 与 `app/shell` 取 `app/` 的东西，两者都只经 `index.ts`：不引用别的屏幕的 ViewModel，也不引用屏幕文件夹里的部件文件。根上的 View 文件（`VideoCutPanel.tsx` 等）只从 `app/shell` 取。这条对桌面上的 `VideoCutNotices` 也不破例，代价是打包：它经 `app/shell/index.ts` 牵进上传、相册与本机导入的模块，打包按引用关系分块，这些模块和窗口共用一块，桌面一加载提示就随之下载。2026-12-21 构建 `3f6e5d491` 实测，提示依赖的共用块从约 20 KB 变成约 58 KB（未压缩），只去掉 `model/` 里加载时运行的代码不能减小它，绕过 `index.ts` 直接引用 `app/shell/notices` 能（#1273 评审）。用户定：守住只经 `index.ts` 的规则，接受这几十 KB（局域网访问，文件名带内容指纹、可长期缓存）；桌面提示变多或这一块明显变大时，给桌面开一个 `app/desk` 入口，不给单个文件开例外。`app/` 内部：`shell/` 不引用任何屏幕，屏幕之间不互相引用。检查见“依赖规则”。

### 依赖规则（Oxlint）

写进 `web/.oxlintrc.json` 的 `overrides`（公共代码的分类见“现状与前提”），规则用 `no-restricted-imports`，随 `npm run lint`（`make check` 的一部分）运行。规则只认写出来的路径，所以要按文件所在的深度写：`app/`、`model/`、`ui/` 都是平的，`../ui` 指剪辑自己的 `ui/`，`../../ui` 是站点的 `src/ui/`（`app/shown.ts` 从站点的 `../../ui/useWindowShown` 转出，`ui/VideoCutNotices.tsx` 用站点的 `DeskNotice`），只禁前者；`screens/` 多一层（`../../model`），根上的文件少一层（`./model`）。接口文件夹沿用现有两条的写法：任何层级指向剪辑的 `api/` 或站点的 `src/api/` 都只放行类型。

| 范围 | 禁止 |
|---|---|
| `src/videocut/model/**` | `react`、`react-dom`；`@tanstack/react-query` 的 hook（`importNames` 列出 `useQuery`、`useMutation`、`useQueryClient` 等）；`^\.\./(ui\|app\|screens)(/\|$)` |
| `src/videocut/app/**` | `^\.\./(ui\|screens)(/\|$)`（剪辑自己的 `ui/`、`screens/`；站点的 `../../ui/` 放行）；只许 `import type`：接口文件夹（剪辑的 `api/`、站点的 `src/api/`）、相册的 `photos/api`、传输中心的 `transfers/store` |
| `src/videocut/screens/**`、根上的 `*.tsx` | 剪辑的 `model/`；接口文件夹只许 `import type`（`screens/` 现有的规则）；`screens/**` 另禁 `@tanstack/react-query`（只有 `VideoCutPanel.tsx` 建 `QueryClient`） |
| `src/videocut/ui/**` | `^\.\./(app\|model)(/\|$)`；接口文件夹（类型也不许） |
| `src/videocut/ui/errors.ts` | 同上，但放行站点的 `src/api/errorMessages.ts`：写成排在后面的单独一条 override，后面的覆盖前面的；放行用 `group` 的 `!` 取反（`"!../../api/errorMessages"`），不依赖正则的前瞻 |

`app/` 的产品文件另有一条 `no-restricted-globals`：禁 `fetch`、`XMLHttpRequest`、`setTimeout`、`setInterval`、`requestAnimationFrame`，`app/drag.ts` 用单独一条 override 放行 `setTimeout`（拖动悬停翻段的计时器），`app/` 的测试不受这一条约束。它只认直接用的全局名，`window.setTimeout` 这类写法拦不住，评审时看。`app/` 里有没有 `class` 由 `app/thin.test.ts` 读源文件查：Oxlint 1.95 没有禁语法的规则（没有 `no-restricted-syntax`）。

第 6 步的屏幕边界：`screens/start/**`、`screens/prepare/**`、`screens/cut/**` 各一条 override（它们的测试各一条，排在后面），在原有 `screens/**` 那几条之外禁 `^\.\./\.\./app/[^/]+/`（任何文件夹里的部件文件）与另两个屏幕（成片页禁 `^\.\./\.\./app/(start|prepare)$`）；根上的 `*.tsx` 禁 `^\./app/(start|prepare|cut)(/|$)` 与 `^\./app/[^/]+/`。Oxlint 用的 Rust 正则没有前瞻，写不出“除了 `cut` 与 `shell`”，所以由 `app/thin.test.ts` 保证 `app/` 的产品文件只在这四个文件夹里；`app/` 内部谁不引用谁（外壳不引用屏幕、屏幕之间不互相引用）也由它读源文件查，免得为每个文件夹再抄一份 `app/**` 的整条规则。`app/` 深了一层，原有的 `^\.\./(ui|screens)` 改成 `^\.\./\.\./(ui|screens)`，相册与传输中心改成 `^\.\./\.\./\.\./(…)`，放行计时器的文件改成 `app/cut/drag.ts`。

`ui/messages/` 比 `ui/` 深一层，所以 `ui/**` 的 `app/`、`model/` 写成 `^(\.\./)+(app|model)(/|$)`：站点没有 `src/app/`、`src/model/`，不会误拦。

根上的 View（`Announcer`、`VenusProviders`、`UploadStallBanner`、`VideoCutNotices`、`VideoCutPanel`）也不许下面三层引用（#1273 评审）：按深度，`app/**` 与它的测试禁 `^\.\./\.\./[A-Z][^/]*$`，`model/**` 禁 `^\.\./[A-Z][^/]*$`，`ui/**` 与 `ui/errors.ts` 禁 `^(\.\./)+[A-Z][^/]*$`。根上的组件都以大写字母开头，这几层往上一级或两级没有别的大写文件可引用，所以按首字母认；`ui/messages/` 若要用 `ui/` 的组件会被误拦，文案文件不用组件，暂不分开写。

测试文件照旧在这些范围里，各去掉测试必需的那几条，写成排在后面的 override：

- `screens/**/*.test.tsx`：多放行 `model/`（`vi.mock` 替身、读查询键）与 `@tanstack/react-query`（组件测试自己建 `QueryClient`、包 `QueryClientProvider`；起草时漏了这一条），接口文件夹仍只取类型，#690 的规则不放宽。
- `app/**` 的测试：只守“不用 `ui/`、`screens/`”。它们要设登录会话（`setSession`）、造 `APIError`，`app/` 的测试以前不在任何规则里。
- 根上的 `*.test.tsx`：不受约束。`VideoCutPanel.test.tsx` 驱动整个窗口与 `app/` 的 hook、经替身的请求读数据（`getTimeline`），以前也不在规则里。

`lib/**` 的规则不变。

起草时没实测的两处 Oxlint 行为（1.95），第 1 步与第 4 步实测：同一条规则落在几条 override 上时，排在后面的**整条替换**前面的（`ui/errors.ts` 的 override 只写 `app/`、`model/` 时，原有的接口文件夹规则不再报）；`paths` 的 `importNames` 能只禁 `@tanstack/react-query` 的几个名字（`useQuery` 报错，`queryOptions` 不报）。

### 提交划分

不建子票。开发在本规格所在的分支与同一个 PR（#1273）里做，分下面六步，每步一个或几个提交，提交说明引用 #1272；进展与每步的验收证据写在 #1272 的评论里。每个提交单独通过 `npx vitest run src/videocut`、`npm run typecheck`、`npm run lint`。

| 步 | 提交 | 这一步的验收 |
|---|---|---|
| 1 事件通道 | `app/announce.ts`、`Announcer.tsx`、`UploadStallBanner.tsx`、`VenusProviders`；`model/errors.ts`（`Failure`）与 `ui/errors.ts`；9 个文件不再引用 `ui/`；`parts.ts` 挪进 `screens/cut/`，`VideoCutNotices` 挪到根上，`limitText` 挪进 `ui/errors.ts` | “事件”一节的提示调用对照表逐行勾完，`app/` 的产品文件不再有 `toast(`、`banner.`、`downloadTold(`；`app/` 的产品文件不引用剪辑的 `ui/`；组件测试不改断言通过 |
| 2 样板：拆 `useEditor` | `model/works.ts`（查询键）、`model/timeline.ts`，`app/editor.ts` 只剩取修订号、锁、重放与事件，新增 `shotNow`；`InPoint.tsx` 改用 `shotNow` | `ThisShot`、`ShotEdits`（含入点）、`UndoButton` 的测试不改断言通过 |
| 3 其余数据逻辑进 `model/` | 分三个提交：桌面级单例与上传的订阅（`venusUpload`、`localImport`、`importTracking`、`album`、并发池、`model/uploads.ts`）；查询与请求（`features`、`works`、`notices`、`network`）；其余（`track`、`told`、`lastSong`、`media`、`localFootage`） | `app/` 只从接口文件夹取类型；`model/` 里没有 React；搬家的测试照旧通过 |
| 4 依赖规则与文档 | Oxlint 规则；改写 `docs/architecture/videocut-center.md` 的“代码结构”与“Venus 改版的网页结构”、`web/src/videocut/AGENTS.md` 的“分层”与“镜头操作只经 `useEditor`”两条 | 规则对故意写错的引用逐条报错；`make docs-check` |
| 5 播放引擎移出 `app/` | 先改本规格（一个提交）；再一个提交：`model/player.ts`（`FilmPlayer` 与 `PlayheadStore`）、`lib/shots.ts`、`model/objectURL.ts`，`releaseMedia` 进 `model/media.ts`，`app/player.ts` 只剩薄 hook；`app/` 的 `no-restricted-globals` 与 `app/thin.test.ts`；技术设计与链到 `app/player.ts` 的文档改路径 | `app/` 的产品文件没有 `fetch`、`class`，计时器只有 `drag.ts` 的；`model/player.test.ts` 不渲染组件测引擎；组件测试不改断言通过；Fake 预览里真的播放：播放与暂停、拖动定位、切换镜头、画面等待与配乐出错 |
| 6 每屏一个 ViewModel | 先改本规格（一个提交）；再一个提交：`app/` 分成 `shell/`、`start/`、`prepare/`、`cut/`，删 `features.ts`、`told.ts`、`lastSong.ts`；三屏的 provider 与 hook，页面改用它们；Oxlint 的屏幕边界与 `app/thin.test.ts` 的文件夹检查；文档改路径 | 页面只引用自己的屏幕与外壳，根上的文件只引用外壳，故意写错的引用逐条被拦；组件测试只改引用路径与包装组件；Fake 预览走开始、准备、成片三页，成片页含编辑、撤销与重做、助手、导出 |

第 3 步最大，分三个提交，评审时可以一个提交一个提交地看。

第 5 步是前四步做完后加的（架构负责人 2026-12-18 定）：前四步做完，`app/player.ts` 仍有约 660 行的播放引擎（逐帧循环、计时器、音画同步），ViewModel 并不薄；按“`app/` 是薄的”这条约定把它挪进 `model/`，并把约定写成检查。

第 6 步也是这样加的（架构负责人 2026-12-18 定）：前五步做完，`app/` 薄了，但仍按部件切，每个页面自己从 `cutStore`、`editor`、`features` 等好几处拼；改成每屏一个 ViewModel，页面要的东西只从一处取。

## 考虑过的替代方案

目标分层由架构负责人定下，本规格没有另比较几套分层。下面是起草时在“怎么做”上真实考虑过的几处，默认做法在前，审核人可以只改其中一条。

- **D1 传输中心的批次名**：`model/album.ts` 往传输中心排队时要给一个名字（今天是 `ui/messages/shared.ts` 的“剪辑 · 素材”），`model/` 不能引用 `ui/`。默认：`VideoCutPanel` 把它交给 `app/`，`app/` 在窗口挂载时设进 `model/venusUpload`（上传只能从窗口里发起，刷新后不自动续传，所以设名字总在第一次上传之前）。另一种：这一句挪进 `model/` 作为常量，`model/` 成为唯一写中文的例外；没选，是为了让文案只在 `ui/messages/`。
- **D2 `VideoCutNotices` 放哪**：默认挪到 `web/src/videocut/` 根上，和 `VideoCutPanel.tsx` 一样算 View，`Desktop.tsx` 改一行引用路径（公共代码的分类见“现状与前提”）。另一种：`ui/VideoCutNotices.tsx` 改成只收 props 的显示组件，同名文件留在原地，数据由根上的新文件传入；它同样要改 `Desktop.tsx` 的引用，还多一个文件，所以没选。
- **D3 `features.ts` 拆不拆**：起草时默认不拆，只把数据部分搬走，页面的 21 处引用不动：按页面拆和搬数据逻辑混在一起，评审时分不清哪些是搬家、哪些是改动。第 6 步改了（架构负责人 2026-12-18 定）：数据逻辑在第 3 步已经单独搬完，拆分可以单独成一步来评；剩下的 585 行按屏幕分进 `app/start/`、`app/prepare/`、`app/cut/` 与 `app/shell/`。
- **D4 测试是否受规则约束**：默认不受，测试要给 `model/` 放替身。另一种是把测试也纳入、替身改走 MSW；部分测试（如 `vi.mock` 相册上传）今天没有 MSW 的对应，改动面更大。
- **`model/` 用不用 React hook**：考虑过让 `model/` 直接导出 `useTimelineQuery` 这类 hook，`app/` 少一层。没选：那样 `model/` 的测试要渲染组件，“不引用 React”的规则也写不出来。
- **事件带不带文案**：考虑过让事件直接带 `ui/messages/` 的键名，`Announcer` 只查表。没选：键名的类型来自 `ui/messages/`，`app/` 就又依赖了 `ui/`。
- **`failed` 带原始的错误对象**：初稿让 `failed` 带 `error: unknown`，由 `ui/errors.ts` 调 `errorText`。评审指出 422 的上限与 `edit_refused` 的原话要 `instanceof APIError` 才分得出，`ui/errors.ts` 照规则引用不了 `APIError`；改成 `model/errors.ts` 拆好的 `Failure`，分支只读字段，`cause` 只交给 `errorText` 取通用文案。
- **提示条也走事件**：考虑过让上传卡住的提示条和 toast 一样经 `Announcer`。没选：提示条要随作品撤下，事件说不出“撤下”，`Announcer` 也不知道当前作品，所以它留在 `WorkRoute` 下的 View 组件里。

## 场景

### 镜头操作的提示不变

- Given：成片页、已生成的作品（`VenusFake`）
- When：点候选替换第 3 镜，再按 Ctrl+Z
- Then：先后出现“已替换镜头 3”“已撤销”两条 toast，与迁移前同文、同序；撤销按钮的状态与迁移前一致

### 修订号冲突时重读

- Given：作品的时间线在别处被改过（替身答 `timeline_conflict`）
- When：成员删除一镜
- Then：时间线重新读取，本次打开没有可撤销的步，页面说服务端的拒绝原因，与迁移前一致

### 导出完成与失败

- Given：作品在导出
- When：替身让导出完成；另一次让导出失败 3 次
- Then：完成时自动下载，toast 带“点此下载”；失败时 toast 带“重试”，第 3 次起加“多次失败，请联系我们”

### 调入点时这一镜被换掉

- Given：成片页，选中第 4 镜，用方向键调它的入点
- When：方向键停下、入点还没发出时，点删除第 4 镜（补进了别的素材）
- Then：旧素材的入点不发到新素材上，与迁移前一致（`InPoint.tsx` 经 `shotNow` 在发送那一刻读这一镜）

### 换作品时撤下上传卡住的提示条

- Given：作品 A 的上传卡住，提示条在显示
- When：回开始页，打开作品 B
- Then：提示条撤下；B 自己卡住时才再显示

### 时间线还没读到时不说话

- Given：成片页在导出中，时间线还没读到
- When：按 Ctrl+Z
- Then：不弹提示，不加锁，与迁移前一致；可以改动的作品在时间线读到之前点镜头操作，按钮也不会因为加锁又解锁而闪一下

### 越层引用被拦

- Given：迁移完成
- When：在 `app/` 的文件里 `import { useToast } from "../ui/Toast"`，或在 `model/` 里引用 `react`
- Then：`npm run lint` 报错，指出违反的规则

### `app/` 里写引擎被拦

- Given：第 5 步完成
- When：在 `app/` 的产品文件里调 `fetch(`、`setTimeout(`（`drag.ts` 以外）或 `requestAnimationFrame(`，或写一个 `class`
- Then：前三个 `npm run lint` 报错；`class` 让 `npx vitest run src/videocut` 里的 `app/thin.test.ts` 失败，说出文件名

### 页面越过自己的屏幕被拦

- Given：第 6 步完成
- When：在 `screens/cut/` 的文件里引用 `../../app/prepare` 或 `../../app/cut/editor`；在 `app/shell/` 的文件里引用 `../cut`
- Then：前两个 `npm run lint` 报错；第三个让 `app/thin.test.ts` 失败，说出文件名

### 播放照旧

- Given：Fake 预览里的成片页
- When：播放、暂停、拖动播放头、点另一镜、画面迟迟不来、配乐加载失败
- Then：与第 5 步之前一样：画面跟着配乐走，等 10 秒说“这段画面加载失败”，配乐失败暂停并说“音乐播放失败”

## 验收证据

- 每个提交：`npx vitest run src/videocut`、`npm run typecheck`、`npm run lint` 通过；组件测试（跑在 MSW 替身 `VenusFake` 上）不改断言，只有引用路径与测试的包装组件可以改。读旧数据形状的单元测试（上传失败的字符串、助手失败的句子）随本规格改的形状改断言，第 1 步记了是哪几处。命令输出与提交号按步记在 #1272 的评论里。
- 依赖规则：在迁移完成的代码上，对每条 override 各写一个故意错的引用，`npm run lint` 都报错；结果记在 #1272 第 4 步的评论里。
- [Fake 预览](../../.agents/skills/fake-preview/SKILL.md)（构建时加 `VITE_VIDEOCUT_STANDINS=1`）里走一遍三个页面：导入与建作品、生成完成的提示、替换与撤销的 toast、导出完成的“点此下载”与导出失败的“重试”、上传卡住的提示条、窗口关掉再开后桌面级上传仍在。截图附在 PR 里。第 5 步另在成片页真的播放：播放与暂停、拖动定位、切换镜头、画面等待与配乐出错。镜头的变速由规划给出，页面没有改速度的控件，所以变速只由 `model/player.test.ts` 与 `Player.test.tsx` 的测试覆盖。第 6 步另走一遍三页：开始页的导入与建作品，准备页的勾选、设置与开始生成，成片页的替换、撤销与重做、助手、导出。
- 交 PR 评审前在共享开发服务器上跑一次 `make check`（[check-on-shared-server](../../.agents/skills/check-on-shared-server/SKILL.md)）。
- 不需要黄金比对：那只用于 Python 算法。

## 边界与失败

- **提示的时机与顺序变了**：今天 toast 在命令里同步弹出，改成事件后经通道转一手。通道同步转发、没订阅者时排队，同一命令里先后发的几个事件保持先后。哪条测试按 toast 出现的先后断言，就是这条风险的检查。
- **单例比页面活得久**：桌面级的 `venusUpload`、`localImport` 在窗口关掉后还在跑，它们今天就不提示，搬家不改这一点。页面级的 `footage` 今天靠成片页挂载时 `bind` 宿主、离开时解绑，宿主不在就不提示、不放入；拆开后 `app/localFootage.ts` 跟着成片页挂载与卸载，离开后不再调 `placeUploaded`、不再发事件，和今天一样。
- **和开着的 PR 冲突**：#1271、#1102 改 `app/player.ts`、`app/localImport.ts`。开工前先看它们是否已合入；没合的，迁移这两个文件的提交放在第 3 步的最后，等它们合入后再变基。第 5 步把 `FilmPlayer` 搬出 `app/player.ts`：#1271 改的正是它（约 880 行增删），后合入的一方要把改动移到 `model/player.ts` 与 `model/player.test.ts`。2026-12-18 用 `git merge-tree` 试合 #1271（`e67e5aae3`）与第 6 步：`git` 认出了 `app/player.ts` → `model/player.ts` 的搬家，它对引擎的改动落进 `model/player.ts`，在那里与 `Player.test.tsx` 各有内容冲突，`Player.tsx` 自动合上；第 6 步又改了 `screens/cut/` 的引用和 `app/` 的全部路径，冲突同样由后合入的一方手工解决。2026-12-21 本 PR 合并 `videocut-center`（含 #1271）时实际这样解决：引擎改动留在 `model/player.ts`；`usePlayerMedia` 新加的静帧 canvas（`still`、`attachStill`）移到 `app/cut/player.ts`；#1271 新加的 23 个测试其实不渲染组件，用的是 `previewPool`，随第 5 步的同类测试搬进 `model/player.test.ts`，只有改动已有页面测试的一处留在 `Player.test.tsx`。
- **转出让分层流于形式**：`app/` 转出纯函数是为了让 View 不引用 `model/`。只许转出纯函数与类型，评审时核对没有转出单例、请求函数或查询键。
- **改动面大**：`app/` 的 23 个产品文件都要改或搬家，`screens/` 与外壳里引用 `app/` 的 33 个文件（含测试）中，用到搬走部分的要改引用路径。靠分步提交与每个提交都过三项检查控制。
- **规则写不准**：Oxlint 的规则只认写出来的路径，`../../api` 是剪辑的还是站点的分不出，所以对两个都只放行类型（与现有规则一致）。第 4 步用故意写错的引用逐条试。
- **时间窗口**：用户说的“这两天没人动 `app/`”是一次做完的前提。超过窗口还没合入，别人的功能 PR 会和搬家冲突；那时先合已经完成的几步（每个提交都能单独通过检查），剩下的另排。
- **回退**：每个提交都能单独通过检查，出问题时按提交 `git revert`，不必整体回退；Oxlint 规则在最后一个提交，回退它不影响已迁好的代码。

## 关联

- 架构：[剪辑中心技术设计 · Venus 改版的网页结构](../architecture/videocut-center.md#venus-改版的网页结构)、[Web 桌面结构与约定](../architecture/web-desktop.md)
- 规格：[Venus](venus.md)、[Venus 成片页](venus-cut.md)
- ADR：不涉及
- 代码：[`web/src/videocut/`](../../web/src/videocut/)、[`web/.oxlintrc.json`](../../web/.oxlintrc.json)、播放引擎 [`model/player.ts`](../../web/src/videocut/model/player.ts)、样板 [`app/cut/editor.ts`](../../web/src/videocut/app/cut/editor.ts)、成片页的 ViewModel [`app/cut/screen.tsx`](../../web/src/videocut/app/cut/screen.tsx) 与 [`screens/cut/ThisShot.tsx`](../../web/src/videocut/screens/cut/ThisShot.tsx)、局部规则 [`web/src/videocut/AGENTS.md`](../../web/src/videocut/AGENTS.md)
- 分支规则：[剪辑中心分支与公共代码](../development/videocut-center-branch.md)
- issue：[#1272](https://github.com/zhongwater123/A-NAS/issues/1272)；先前的分层重构 [#639](https://github.com/zhongwater123/A-NAS/issues/639)、骨架 [#695](https://github.com/zhongwater123/A-NAS/issues/695)、样板链路 [#699](https://github.com/zhongwater123/A-NAS/issues/699)
