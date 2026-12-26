# 防睡眠插件维护说明

## 判断是否在运行

`running.ts` 定义列表 `BusySessions`，选出状态为 working 或 failed 的会话，再按会话摘要的 `busy` 判断。`busy` 是会话中正在工作的对话数，包括主对话和子代理。不能只看 working 状态：主对话失败后会话状态固定为 failed，子代理可能仍在工作。

`server.ts` 还会用 `ServerRuntime.currentWorker` 核对会话进程是否连着。等待批准的会话空闲约 5 分钟后进程会退出，进程也可能崩溃，这时摘要中的 `busy` 仍大于 0。页面开着时进程不会退出，所以等待批准的会话仍算在工作。

列表每页 50 行，按 `busy` 从多到少排序，只看第一页。

## 保持和放行

`keeper.ts` 的 `Keeper` 决定何时申请和放行，不涉及具体系统，时钟由外部传入，便于测试。会话列表变化时更新一次，另外每 15 秒更新一次，因为会话进程退出和保持时间到期都没有通知。

全部停下后继续保持 10 分钟（`LINGER_MS`）。Windows 11 和 macOS 放行后不会重新计算无人操作的时间，如果这时已经超过系统的睡眠设置，电脑会立即睡眠。

## 系统接口

`power.ts` 为每个系统启动一个子进程，由它持有防睡眠请求。结束子进程就是放行，插件停用、重新加载或 Roam 关闭时都会放行。子进程自行退出时报告错误，1 分钟后重新申请。

- **Windows**：用 PowerShell 调用 `PowerCreateRequest` 和 `PowerSetRequest`，同时申请 `PowerRequestSystemRequired`（用于 S3 睡眠）和 `PowerRequestExecutionRequired`（用于现代待机）。Node.js 的 `node:ffi` 仍是实验功能，因此没有在 Roam 进程内直接调用。启动时要去掉环境变量 `PSModulePath`，否则从 PowerShell 7 启动 Roam 时，Windows PowerShell 5.1 会加载错误的模块。Roam 异常退出时标准输入关闭，脚本随之结束。
- **macOS**：运行 `caffeinate -i -w <Roam 进程号>`，Roam 异常退出时随之结束。
- **其他系统**：`acquirers` 中没有对应的方法，插件不注册任何内容。

两种系统都不请求保持屏幕常亮。

## 测试

`npm test` 包括三部分：

- `keeper.test.ts`：用测试时钟检查保持、放行和重试。
- `power.test.ts`：在 Windows 和 macOS 上真实申请一次，再向系统查询结果。Windows 查询的是所有程序的总状态，其他程序正在阻止睡眠时跳过这项测试。
- `session.test.ts`：在临时 Pi Roam 实例中用假供应商运行真实会话。`power.ts` 换成只计数的版本，因此在 Linux 上也能运行。

代码模式的沙箱时钟在脚本运行期间不走，测试中需要让工具运行一段时间时用固定次数的循环，不能用 `Date.now()` 计时。

在 Windows 上，测试和检查通过 `test/links.mjs` 用目录联接代替符号链接，不需要创建符号链接的权限。

## 发布

发布时同步修改 `package.json`、`package-lock.json` 和 `plugin.json` 的版本号，以及 README 中 macOS 安装命令里的版本号。创建标签为 `v<版本>` 的 GitHub Release，`publish.yml` 将运行检查和测试，核对版本后通过 npm Trusted Publishing 发布。工作流文件名必须与 npm 的绑定一致。

不要在仓库里直接运行 `npm publish`：npm 的版本号不能重复使用，正式版本会因此无法由 Release 发布。
