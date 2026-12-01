# 问题反馈面板晚到时，测试在焦点移入之前断言

状态：resolved，只影响测试，确定性复现与修复都在测试中完成，实机没有可补充的证据
更新时间：2026-11-30

## 症状与影响

[`FeedbackChannel.loading.test.tsx`](../../web/src/feedback/FeedbackChannel.loading.test.tsx) 的用例“downloads the panel when it first opens, keeps the button busy meanwhile, then sends as before”在 main 的 CI 上失败一次：提交 `885a64f9` 的 Project checks（[CI 46345030577](https://github.com/zhongwater123/A-NAS/actions/runs/46345030577)）报 `expected <body><div>…(1)</div></body> to be <textarea id="_r_1_" …(3)></textarea>`，即面板出现后焦点还在 `body` 上。那次这个用例用了 1713 ms，开发机 B 上约 1000 ms。同一份代码在共享开发服务器的 `make check` 中通过，只差文档的 `43bfa3d7` 在 CI 上也通过。

只影响测试。用户这边，面板画出后焦点在 React 的下一个任务里移入输入框；effect 总会运行，产品没有缺陷。

## 复现

开发机 B，WSL 的 ext4 副本，每次单独运行这个文件：

- 自然发生的概率很低：原用例空闲时 30 次、与三个忙循环共用一个 CPU 核时 30 次，全部通过。临时探针在 `findBy…` 返回时记录焦点：面板代码点击后立即到达的 50 次焦点都已就位；点击 400 ms 后才到达的 40 次中，有 1 次焦点还没移入。
- 确定性复现：在用例的临时副本里，让面板代码点击 400 ms 后才到达，并在面板出现后的微任务之后（`process.nextTick`）忙等 2 ms，模拟 CI 机器上的一次停顿：原用例 10/10 失败，报错与 CI 逐字相同。

## 观察事实

- 面板自 #679 起懒加载（[`FeedbackChannel.tsx`](../../web/src/feedback/FeedbackChannel.tsx)）。输入框在 [`FeedbackEditor.tsx`](../../web/src/feedback/FeedbackEditor.tsx) 的 `useEffect` 中取得焦点；“没有加载出来”的提示在 `PanelMissing` 的 `useEffect` 中把焦点给“关闭”。
- React 19.3 只对同步车道的提交（点击、按键这类离散事件）在提交末尾运行 effect（`react-dom-client` 中 `0 !== (pendingEffectsLanes & 3) && flushPendingEffects()`）。代码到达后显示面板是重试车道的提交，effect 作为 Scheduler 的另一个任务排队；Scheduler 每次提交后都让出（提交调用 `requestPaint`），所以 effect 总在之后的一个 `setImmediate` 里运行。
- 重试距离显示占位不到 300 ms 时，React 推迟到 300 ms 再用 `setTimeout` 提交（`FALLBACK_THROTTLE_MS`）。这时 effect 的 `setImmediate` 在同一轮事件循环的 check 阶段运行，早于提交之后才安排的任何定时器。超过 300 ms 时，提交本身就在 Scheduler 的 `setImmediate` 里，effect 的那个排到下一轮。
- `findBy…` 在提交引起的 MutationObserver 微任务里判定通过；Testing Library 的 `asyncWrapper` 再等一个 `setTimeout(0)`（Node 中为 1 ms）才把结果交给用例。Node 的下一轮事件循环先执行到期的定时器，再执行 `setImmediate`；libuv 的时钟以毫秒计，只要两者之间跨过一个毫秒刻度或机器停顿一下，用例就先断言，effect 后运行。
- 点击里的断言不受影响：user-event 的点击在 `act` 中进行，`act` 结束前 effect 已经运行，所以“关闭后焦点回到按钮”的断言一直稳定。

## 假设

| 假设 | 验证方法 | 结果 |
|---|---|---|
| 组件有时根本不移动焦点 | 在复现条件下改用 `waitFor` 等焦点 | 排除：10/10 等到焦点 |
| 提交太慢（超出 5 ms 时间片），effect 被挤到后面 | 在面板旁放一个忙等 20 ms 的 layout effect，代码 400 ms 后到达 | 排除：10/10 焦点已就位。停顿发生在 Testing Library 安排定时器之前，不改变次序 |
| 用例在 effect 运行前断言 | 在 Testing Library 安排定时器之后停顿 2 ms | 成立：代码 300 ms 后到达时 10/10 失败；同样停顿、代码立即到达时 10/10 通过 |

## 根因

用例在 `findBy…` 返回后立刻断言焦点，而焦点在 effect 里移动。面板的代码在点击之后才到达，显示它的提交不在 `act` 里，effect 由 Scheduler 稍后运行。CI 机器上代码晚于 300 ms 到达、随后又有一毫秒以上的间隔时，Testing Library 让出的定时器先于 effect 执行，用例先断言。

## 修复与回归证据

- 修复：两处焦点断言改为 `await waitFor(...)`，等它断言的条件；[`FeedbackChannel.test.tsx`](../../web/src/feedback/FeedbackChannel.test.tsx) 中那处焦点断言在单独运行时也会先加载面板，一并改。组件不改：effect 总会运行，改成 `useLayoutEffect` 只是为测试改变产品代码。
- 约定写进 [Web 桌面的测试](../architecture/web-desktop.md#测试)：不是点击或按键直接引起的显示，effect 的结果用 `waitFor` 等。
- 回归：同样的注入条件下，修复后的用例 10/10 通过；空闲时 30 次、与三个忙循环共用一个 CPU 核时 30 次，全部通过；`FeedbackChannel.test.tsx` 单独运行“shows the open count…” 10 次、整个文件 5 次，全部通过。
- 变异检查：删掉输入框或“关闭”的 `focus` 调用，对应的用例在 `waitFor` 的 5 秒上限后失败，断言仍然有效。

## 关联

- 测试：[`FeedbackChannel.loading.test.tsx`](../../web/src/feedback/FeedbackChannel.loading.test.tsx)、[`FeedbackChannel.test.tsx`](../../web/src/feedback/FeedbackChannel.test.tsx)
- 代码：[`FeedbackChannel.tsx`](../../web/src/feedback/FeedbackChannel.tsx)、[`FeedbackEditor.tsx`](../../web/src/feedback/FeedbackEditor.tsx)、[`lazyCode.ts`](../../web/src/ui/lazyCode.ts)
- 规格：不涉及
- ADR：不涉及
- 运行手册：不涉及
