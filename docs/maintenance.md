# 防睡眠插件维护说明

## 判断是否在运行

`running.ts` 定义列表 `ActiveSessions`，选出状态为 working 或 failed 的会话，再按会话摘要的 `busy` 判断。`busy` 是会话中正在工作的对话数，包括主对话和子代理。不能只看 working 状态：主对话失败后会话状态固定为 failed，子代理可能仍在工作。

`server.ts` 还会用 `ServerRuntime.currentWorker` 核对会话进程是否连着。等待批准的会话空闲约 5 分钟后进程会退出，进程也可能崩溃，这时摘要中的 `busy` 仍大于 0。页面开着时进程不会退出，所以等待批准的会话仍算在工作。

列表每页 50 行，先按 `busy`、再按最后一条消息的时间从大到小排序，只看第一页。

## 进程断开后的恢复

`worker.ts` 通过 `work.ts` 的 `WorkerSignal` 向服务端登记两种状态，登记本身不会让进程常驻：

- `worker` 随会话进程中的插件一起加载。进程启动后、登记任务前就被运行器主动关闭时，服务端能从这个登记的撤销得知要取消恢复。
- `task` 跟随 `SessionHarness`。只要 Durable 有可执行的任务（`active`）或定时唤醒（`deadline.wakeAt`），进程就持有它。仅等待批准时这两个条件都不成立，进程会在空闲退出前撤销任务登记。不能用 `WorkerBusy` 代替这两个条件，它还统计搜索索引和备份等后台工作。

`server.ts` 用 `host.references` 观察登记，用连接提供的会话 ID 区分进程。登记消失时，先看运行器是否正在主动关闭进程（`stopping`），再等连接关闭回调结束，检查 `currentWorker`。只有任务登记消失、仍在忙碌列表中、进程不再连接且没有主动关闭的会话才进入恢复队列。启动插件时不根据旧的忙碌状态推断进程崩溃。

`recovery.ts` 先留 2 秒给 Roam 自行恢复。恢复队列非空时，服务端每隔 2 秒检查一次，独立于额度检查。它核对归档状态、忙碌列表和连接后，像 Roam 启动时一样短暂持有 `SessionStart`。插件只请求启动进程，任务恢复由 Durable 负责。插件不调用运行器的 `retry`，以免解除主动停止，也不会发送消息或重放可能已经产生外部影响的操作。

进程连上服务端或响应 `SessionStart` 时，任务可能还没恢复。插件等到收到任务登记才确认恢复。若 15 秒后仍未登记，插件再查一次连接：已断开就重试，仍在线则可能是会话转入等待批准，结束本次检查。运行器主动关闭进程时立即取消等待。

同一时间最多请求启动 4 个进程。单次请求限时 30 秒，出错后至少等 15 秒重试。启动后 5 分钟内再次断开时沿用本轮次数，累计 3 次仍未恢复就记入服务端日志并停止尝试。会话停下或从列表中消失时取消等待。恢复队列和次数只在内存中，重载本插件时清空。

## 判断是否有远程页面

`web.ts` 让每个页面在显示期间持有 `remote-page.ts` 中的 `RemotePage`，`server.ts` 用 `host.references` 查看有没有页面持有它。页面关闭、切到后台或断开连接时，Chord 会撤销引用，不需要页面发送心跳。

- 地址是 `localhost`、`127.0.0.1` 或 `::1` 的页面不持有。本机的窗口可能一直开着，算进来电脑就不会睡眠。
- 页面通过 `useHeld` 持有引用。断线期间引用仍在，重新连上后服务端立即知道，不用等页面重新登记。Mac 短暂唤醒往往只有十几秒，修改时要保留这一点。
- 所有登录的用户都可以持有 `RemotePage`，包括受邀加入的人，代理不可以。不支持的系统上也要提供它，否则页面会一直等待。
- 在 Radius 的网页中切换到另一台 Pi 时，旧页面会被卸载，引用随之撤销。如果 Radius 改为只隐藏旧页面，它的 `visibilityState` 仍是 `visible`，电脑会一直不睡眠。

## 保持和放行

`keeper.ts` 的 `Keeper` 决定何时申请和放行，不涉及具体系统，时钟由外部传入，便于测试。有代理在工作、有远程页面、有会话在等待恢复进程或重置额度时保持。会话列表、任务登记或远程页面变化时更新一次，每轮检查进程恢复或额度重置后也会更新，额度检查间隔为 15 秒。

都没有后继续保持 10 分钟（`LINGER_MS`）。Windows 11 和 macOS 放行后不会重新计算无人操作的时间，如果这时已经超过系统的睡眠设置，电脑会立即睡眠。

插件停用和 Roam 关闭时立即放行。重新加载插件时，Chord 先关闭旧实例，再启动新实例，所以旧实例推迟 30 秒放行（`HANDOVER_MS`），等新实例重新申请，避免电脑在空档中睡眠。

## 等待额度重置

启动后收到会话列表时，先检查一次主对话失败的会话，以后每 15 秒检查一次：

1. `conversation.ts` 的 `mainFailure` 以服务端身份读取主对话的报错和失败时间。报错不在会话摘要中，要从会话的 `AgentKind` 读取。
2. `quota.ts` 的 `wakeTime` 从报错中取出重置时间，算出唤醒时间。
3. `waits.ts` 的 `QuotaWaits` 等到唤醒时间，重新读一次报错。如果仍是额度用完并且没有更晚的重置时间，就调用 `resume` 发送消息。失败的状态由会话进程异步上报，用户可能刚让会话继续，所以 `resume` 发送前再确认一次会话没有在运行。

会话有新消息或到了唤醒时间时重读报错。没有在等的会话还会每 5 分钟重读一次，因为两次失败之间可能没有新消息。

读取或发送出错时每分钟重试，连续出错 3 次后不再等，避免一直阻止睡眠。`resume` 用失败时间作为 `requestId`，发送超时后重试不会重复发出消息。

等待状态只在内存中。重新加载插件或重启 Roam 后，从失败的会话重新算出。第一次看到时已经过了唤醒时间的会话不唤醒，否则安装插件或启动 Roam 时会唤醒很久以前停下的会话。

支持的报错格式：

| 来源 | 格式 | 说明 |
| --- | --- | --- |
| 返回 `usage_limit_reached` 的接口，包括 Magpie 的 Responses 接口 | `"resets_at":1798275904`、`"resets_in_seconds":5552` | 优先用 `resets_at` |
| Magpie 的其他接口 | `until 09:05 UTC+0`、`until Dec 28 11:00:30 UTC+5:30`、`out of its allowance: not asked again before 09:05 UTC+0` | 每个账号写一个时间，取最早的。当天的不写日期，10 分钟以内的带秒。格式见 Magpie 的 `heldClockIn`（`internal/gateway/routing.go`） |
| 在 Roam 中登录的 ChatGPT | `Try again in ~42 min.` | 格式见 `@earendil-works/pi-ai` 的 `openai-codex-responses`。只有 SSE 连接的报错写了时间。Roam 默认先用 WebSocket，这时报错里没有时间，会话不会自动继续 |

同一条报错的字段和文字中都有时间时，取晚的。Magpie 设置了 Retry-After 上限（`RetryAfterCap`）时，`resets_at` 按截短后的时间计算，文字中的时间仍然准确。

相对时间和没写日期的时间从失败时间算起。Roam 不提供失败的时间，所以用主对话的 `lastActivityAt`，即最后一条记录的时间。失败后手动压缩会让它变新，因此重读时如果报错没变，就沿用第一次读到的时间。

没有写明额度用完的 429 会先由 Roam 自动重试 3 次，约 14 秒。重试期间会话仍在工作，最后一次失败后才开始等待。

## 系统接口

`power.ts` 为每个系统启动一个子进程，由它持有防睡眠请求。结束子进程就是放行。子进程自行退出时报告错误，1 分钟后重新申请。

- **Windows**：用 PowerShell 调用 `PowerCreateRequest` 和 `PowerSetRequest`，同时申请 `PowerRequestSystemRequired`（用于 S3 睡眠）和 `PowerRequestExecutionRequired`（用于现代待机）。Node.js 的 `node:ffi` 仍是实验功能，因此没有在 Roam 进程内直接调用。启动时要去掉环境变量 `PSModulePath`，否则从 PowerShell 7 启动 Roam 时，Windows PowerShell 5.1 会加载错误的模块。Roam 异常退出时标准输入关闭，脚本随之结束。
- **macOS**：运行 `caffeinate -i -s -w <Roam 进程号>`，Roam 异常退出时随之结束。
  - `-i` 申请 `PreventUserIdleSystemSleep`，阻止闲置睡眠，但在短暂唤醒（Dark Wake）期间无效，见 macOS SDK 的 `IOPMLib.h`。
  - `-s` 申请 `PreventSystemSleep`，在短暂唤醒期间也有效，因此页面在这时连上后，电脑不会马上再次睡眠。它只在接通电源时起作用，合上盖子或手动睡眠时也会让电脑继续运行，只关闭屏幕。用电池时 `pmset -g assertions` 仍会列出它，但它不起作用。
  - `IOPMLib.h` 把 `PreventSystemSleep` 标为已废弃，但 `caffeinate` 的手册仍列出 `-s`，苹果公开的源码中 powerd（`PMAssertions.c`）和内核（`IOPMrootDomain.cpp`）也仍按上述方式处理。macOS 大版本更新后需重新核对。头文件推荐的 `NetworkClientActive` 在接通电源时效果相同，但 `caffeinate` 不能申请它。
- **其他系统**：`acquirers` 中没有对应的方法，插件只提供 `RemotePage`，不等待额度重置。

两种系统都不请求保持屏幕常亮。

## 测试

`npm test` 包括以下部分：

- `keeper.test.ts`、`waits.test.ts`、`recovery.test.ts`：用测试时钟检查保持、放行、等待、唤醒、进程重连和重试上限。
- `quota.test.ts`：检查各种报错格式。
- `power.test.ts`：在 Windows 和 macOS 上真实申请一次，再向系统查询结果。Windows 查询的是所有程序的总状态，其他程序正在阻止睡眠时跳过这项测试，包括本机的 Roam 已安装本插件，并且有会话在运行或有远程页面时。
- `web.test.ts`：在真实浏览器中检查页面何时持有 `RemotePage`。只在环境变量 `PI_ROAM_BROWSER_TESTS` 为 `1` 时运行，需要 Chrome 或 Chromium。页面代码与系统无关，CI 只在 Linux 上运行这项测试。测试只能从本机地址打开页面，所以去掉了 `web.ts` 对地址的判断，修改这个判断后要在其他设备上实际打开一次。
- `session.test.ts`：在临时 Pi Roam 实例中运行真实会话，由 `provider.ts` 在本机模拟供应商。`power.ts` 换成只计数的版本，因此在 Linux 上也能运行。恢复测试在第一次请求模型时结束该测试会话的进程，只观察供应商是否再次收到请求。直接查询会话的回答会启动进程，不能用来判断插件是否恢复了进程。测试也覆盖主动停止、运行器关闭进程、热更新，以及恢复的进程在登记任务前再次崩溃或被主动关闭。等待额度重置的测试把几个间隔改短，约需 30 秒。

在 Windows 上，测试和检查通过 `test/links.mjs` 用目录联接代替符号链接，不需要创建符号链接的权限。

## 发布

发布时同步修改 `package.json`、`package-lock.json` 和 `plugin.json` 的版本号，以及 README 中 macOS 安装命令里的版本号。创建标签为 `v<版本>` 的 GitHub Release，`publish.yml` 将运行检查和测试，核对版本后通过 npm Trusted Publishing 发布。工作流文件名必须与 npm 的绑定一致。

不要在仓库里直接运行 `npm publish`：npm 的版本号不能重复使用，正式版本会因此无法由 Release 发布。
