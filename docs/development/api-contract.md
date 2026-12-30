# API 契约开发

更新时间：2026-12-02

修改产品 API、重新生成客户端或补充响应校验时阅读本文。

## 接口契约

产品 API 的契约是 OpenAPI 3.1，按领域分文件（#220）：

- [`api/openapi.yaml`](../../api/openapi.yaml) 是根，逐条以 `$ref` 列出每个路径与组件，按领域分组；
- `api/paths/<领域>.yaml` 写路径与操作，`api/components/<领域>.yaml` 写参数、响应与 schema，跨领域共用的错误响应、CSRF 头与两个公共类型在 `api/components/common.yaml`；
- 新增路径或组件时写进它所属领域的文件，再在根文件同一领域的分组中加一行引用。根文件列出组件，打包后的组件名就是根文件中的键。

改了 `api/` 下的任一文件，运行 `make api`（或在 `web/` 中 `npm run generate`），把它写出的文件一起提交：

| 生成文件 | 来源与用途 |
|---|---|
| `api/openapi.bundle.yaml` | Redocly CLI 打包的单个文档；Go 契约测试经 `internal/openapitest` 加载它（`api` 包嵌入） |
| `web/src/api.generated.ts` | openapi-typescript 从打包结果生成的路径、操作与 schema 类型，每个 schema 以自己的名字导出 |
| `web/src/api.validators.generated.ts` | Ajv 预编译的响应校验函数，只覆盖 `tools/openapi/validators.mjs` 列出的操作 |
| `web/src/<领域>.validators.generated.ts` | 只有一个窗口要校验的 schema，随那个窗口加载，不进首屏；每项写在 `tools/openapi/validators.mjs` 的 `WINDOW_SCHEMAS` 表中 |

`make check` 的第一步 `make api-check` 先用 Redocly CLI 检查契约（`redocly lint`，规则在 [`api/redocly.yaml`](../../api/redocly.yaml)，逐条核对过的例外在 `api/.redocly.lint-ignore.yaml`），再重新生成这些文件，与已提交的不一致即失败。Go 契约测试读的是打包结果，改了契约先运行 `make api` 再跑 `go test`。两个分支都改了契约时，生成文件冲突不必手工合并：取任一边，解决源文件的冲突后重新运行 `make api`。

生成工具在 [`tools/openapi`](../../tools/openapi/package.json) 中有独立的 npm 包，与 `tools/golangci-lint` 同理：openapi-typescript 依赖 TypeScript 5 的编译器 API，而 Web 客户端用 TypeScript 7。Makefile 以 `REDOCLY_TELEMETRY=off` 运行 Redocly CLI，并关闭更新检查，生成过程不联网。

Web 客户端只经 [`api.ts`](../../web/src/api/client.ts) 的 `client`（openapi-fetch）调用产品 API，类型从 `api.generated.ts` 取，不再手写接口：

- `call()` 把结果展开为数据，失败时抛出带服务端错误码的 `APIError`；二进制与 multipart 请求体经 `rawBody()` 原样发送。
- CSRF 令牌由客户端按方法添加：除 GET 与 HEAD 外的请求都带 `X-CSRF-Token`，与服务端 `withMutation` 的划分一致。带进度的上传（XHR）与 tus 也从 `csrfHeader(method)` 取同一规则，调用方不再传参。
- 桌面外壳在窗口错误边界之外读取的响应（登录、状态栏、通知、头像、壁纸、应用快捷方式、VNAS、分享提醒、传输提示与问题反馈），由客户端中间件按契约校验，不符合的响应让这次调用以 `malformed_response` 失败，而不是让桌面空白（[10-07 的空白桌面](../investigations/2026-10-07-blank-disk-plan-ui-crash.md)；测试见 [`client.test.ts`](../../web/src/api/client.test.ts)）。桌面外壳的校验只管形状（类型、必有字段、枚举与 `null`），格式与字符串长度留给服务端：服务端按字符数限制昵称，生成的校验只能按 UTF-16 单元计数。外壳新读取一个接口时，把操作加进 `validators.mjs` 的列表并运行 `make api`；只有一个窗口要校验的在 `WINDOW_SCHEMAS` 中加一项，由那个窗口自己调用校验函数，例如[存储计划](../../web/src/settings/storagePlan.ts)；这些响应在 Go 侧也要有契约测试，用 `openapitest.Check` 校验请求与响应（如 `internal/httpapi/shell_contract_test.go`）。

- [应用中心](../../web/src/appcenter/InstallSheet.tsx)用服务端任务开始时间核对安装结果，给对应的窗口校验器启用 `dates`。生成时由 Zod 提供带时区的日期时间规则，Ajv 将它编入校验器。构建后浏览器无需加载这两个库。用[回执测试](../../web/src/appcenter/AppCenterPanel.test.tsx)覆盖不存在的日期和带纳秒、时区偏移的时间。

Web 测试由 [MSW](https://mswjs.io/) 应答产品 API（[`test/server.ts`](../../web/src/test/server.ts)）。处理器用 openapi-msw 按 `api.generated.ts` 的路径与类型编写，按领域放在 [`test/handlers/`](../../web/src/test/handlers/shell.ts)，测试数据也以生成的类型声明：路径不在契约中、状态码或响应形状不对时无法通过类型检查，外壳的响应在运行时还会被客户端拒绝。没有处理器应答的请求让发出它的测试失败（[`test/setup.ts`](../../web/src/test/setup.ts)）。jsdom 的 `FormData` 进不了 Node 的 `Request`，[`test/forms.ts`](../../web/src/test/forms.ts) 为处理器留下原表单（`formOf`）；带进度的上传与 tus 在测试中替换 `XMLHttpRequest` 或 tus-js-client。

## 服务端的契约测试

服务端的响应从两处对照契约检查，判定用同一个函数 [`openapitest.Response`](../../internal/openapitest/openapitest.go)（底层是 kin-openapi）：契约没有为这个操作声明的状态码算不符合，声明了的状态码下响应体与响应头要与契约一致。

- **手写的测试**：`internal/httpapi` 的测试把请求与它得到的响应交给 `openapitest.Check`，它先检查请求本身符合契约，再交给 `Response`。
- **按契约自动发请求**：[`automatic_test.go`](../../internal/httpapi/automatic_test.go) 启动 Fake 模式的产品服务（真实的 `anas-api`，宿主机是模拟的），让 [Schemathesis](https://schemathesis.readthedocs.io/) 按契约给每个操作生成请求。请求经过测试里的一个代理，代理用 `openapitest.Find` 找到操作，再交给 `Response`。启用与登录、用户管理、AI 助手和联网搜索不发，原因写在该文件的 `unasked`；工具该问而没有问到某个操作时测试失败，所以它什么都没做时不会通过。

两处得到的成功响应记在一起。每次完整运行之后，[`TestMain`](../../internal/httpapi/main_test.go) 把“契约声明了 2xx、却没有任何经检查的 2xx 响应的操作”与 [`testdata/unchecked-operations.txt`](../../internal/httpapi/testdata/unchecked-operations.txt) 对比，不一致就让这次运行失败：

- 不在清单里的操作没有经检查的成功响应：它是新加的，或者丢了原来的检查。自动请求拿不到它的成功响应时（多半因为它要先有数据），给它写一个成功响应经过 `openapitest.Check` 的测试，不往清单里加行。
- 清单里的操作现在有了经检查的成功响应，或已经从契约删除：把它从清单删掉，以后再丢掉检查就会被发现。

自动请求得到的不符合契约的响应与 [`testdata/contract-findings.txt`](../../internal/httpapi/testdata/contract-findings.txt) 对比，规则相同：清单里没有的，改契约（声明这个状态码）或改响应，不往清单里加行；改好的从清单删掉。

两份清单只减不增。上面的对比两个方向都会失败，分不出“为了通过而加的一行”，所以另有 [`scripts/contract-lists.sh`](../../scripts/contract-lists.sh)（`make contract-lists`，在 `make check` 里）把清单与改动的基线对比：比基线多出一行就失败。基线怎么取、没有 Git 历史时怎样，见脚本开头。

怎样运行：

- `make test` 按 [`tools/schemathesis/requirements.txt`](../../tools/schemathesis/requirements.txt) 装好 Schemathesis（第一次要从 PyPI 下载几十 MB，依赖见[测试与验证](testing.md)），用 `ANAS_CONTRACT_TOOL` 告诉测试它在哪里。整个包因此多用约 8 秒。
- 直接运行 `go test ./internal/httpapi` 时没有这个变量，自动请求的测试被跳过。这时只能发现“清单里的操作已经有了检查”，发现不了“操作不在清单里”，输出里会写明；`make race-test` 也是这样。
- 只跑一部分测试（`-run`、`-skip`、`-list`）时不做对比。

为什么只用工具的一个阶段：2026-12-02 在共享开发服务器上量过，只跑它从契约的边界值取请求的阶段（`--phases coverage`）、单线程、固定种子时，从空状态连跑 4 次、换 3 个种子，拿到成功响应的是同一批 121 个操作；用 4 个线程，或加上随机生成请求的阶段，每次会差几个操作，拿来当门禁会无故失败。随机阶段能找到这里找不到的问题（当天找到 3 个上传操作把读不出分段的请求体答成 500，已修），它不在门禁里，要用时手动对 Fake 预览栈运行。

为什么对比要让运行失败：它原来只是一份报告，而 `go test ./...` 不显示通过的包的输出。2026-10-27 到 11-30 的五周里，没有经检查的成功响应的操作从 89 个涨到 146 个，门禁一直是绿的（[#307](https://github.com/zhongwater123/A-NAS/issues/307)）。现在的数就是两份清单的行数。契约没有声明 2xx 的操作（WebSocket 升级、MCP 端点的 `GET` 与 `DELETE`）没有成功响应可查，不计入。

## 关联

- [开发环境入口](LOCAL_ENVIRONMENT.md)
- [测试与验证](testing.md)
- [OpenAPI 根文件](../../api/openapi.yaml)
