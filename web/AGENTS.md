# Web 桌面（web/）

在本目录改代码前要知道的约定；根目录的 [AGENTS.md](../AGENTS.md) 仍然适用。结构与约定的权威说明在 [Web 桌面结构与约定](../docs/architecture/web-desktop.md)。

- 产品 API 的类型与响应校验从契约生成（`src/*.generated.ts`），不手改、不手写接口类型；改契约见 [api/AGENTS.md](../api/AGENTS.md)。调用只经 `src/api/client.ts` 的 `client`。
- 对话框、菜单、提示与悬浮卡片用 `radix-ui`，封装在 `src/ui/`；容量、时间与错误文案用 `src/lib/` 和 `src/api/errorMessages.ts`，不在功能里另写。新代码不为接口数据手写缓存、去重与轮询（迁移到 TanStack Query，#271）；一次计算内部的临时查表不在此列。
- 写操作失败后怎么办只有一条规则（[规格](../docs/specs/web-errors-and-time.md#写操作失败之后)），用 `src/api/unanswered.ts`。不为单个窗口另加“结果未确认”的状态、“核对”按钮或写入限制：2026-12 每个窗口各写一套，是修复总在改上一次修复的主要原因。
- 样式用 CSS Modules 与 `src/styles/tokens.css` 的令牌；窗口一律经 `src/ui/lazyCode.ts` 懒加载。首屏体积有上限（`.size-limit.js`），超出即构建失败。写操作和核对结果的代码随窗口加载，不在操作时才 `import()`：NAS 升级后，旧页面引用的分块文件已经没有，写操作会因此失败。
- 界面设计与文案按[界面设计与文案](../docs/architecture/web-desktop.md#界面设计与文案)：一次到位、文案只写事实与操作、不动 `.desktop-shell` 的尺寸与溢出。
- 测试：Vitest 与 Testing Library，请求由 MSW 按契约应答（`src/test/handlers/`），按角色与可访问名称查元素。单个文件：`npx vitest run src/<路径>`；类型检查：`npm run typecheck`。在编码工具里跑 Vitest 时加 `--reporter=default`，否则看不到通过的测试打印的报错。
- [重构验证](../docs/development/refactoring.md)。卸载用到的模拟函数在 `cleanup()` 后用 `onTestFinished` 恢复，不全局屏蔽报错。
- 改了界面的 PR，交付前在 Fake 预览里走一遍改到的流程（检出在 Windows 盘上用 [fake-preview](../.agents/skills/fake-preview/SKILL.md)，其他情况[在本地运行](../docs/development/LOCAL_ENVIRONMENT.md#在本地运行)）：先写下预期，再看结果，写进 PR。
- 只改了 CSS Module 通过 `@import` 引入的文件时，用 `npx vitest run --no-fsModuleCache src/<路径>` 复测样式。入口未变时 Vitest 可能复用旧样式，`--no-cache` 也可能读到旧规则。
- 组件里的 `setTimeout` 与 `setInterval` 在卸载时清掉：测试结束、jsdom 拆掉后才触发的计时器报 `window is not defined`，整轮 Vitest 失败（提示框的计时器先后让 #253、#683 的 CI 偶发失败）。
- 格式化：提交前在仓库根运行 `make fmt`（编辑后的钩子也会运行）；整个目录可用 `npm run format`。
