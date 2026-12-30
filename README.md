# 防睡眠

有会话在运行，或在其他设备上查看页面时，阻止电脑自动睡眠的 [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 插件，支持 Windows 和 macOS。插件名为 `posvdm.keep-awake`。

- 任意会话的主代理或子代理在工作时，电脑不会因为无人操作而睡眠，屏幕仍按系统设置关闭和锁定。
- 工作中的会话进程意外断开时，插件会[尝试恢复进程](#会话进程意外断开)，即使没有人打开这个会话。
- 在手机、平板等其他设备上通过 Radius 或其他远程地址打开 Pi Roam 时，只要页面显示在屏幕上，电脑同样不会睡眠，即使没有会话在运行。
- 会话因模型额度用完而停下，并且报错写明了重置时间时，插件继续阻止睡眠，等额度重置后[让会话接着运行](#额度用完后自动继续)。
- 会话全部停下，远程页面也都关闭、切到后台或断开 10 分钟后，插件不再阻止睡眠。如果这时无人操作的时间已经超过系统的睡眠设置，电脑会立即睡眠。

## 安装

需要 Pi Roam 1.10 或更高的 1.x 版本。如果 Roam 支持从 npm 安装插件，运行：

```sh
pi-roam plugin install npm:pi-roam-keep-awake
```

如果 Roam 没有附带 npm（如 Windows 版或 macOS App），可从 npm 下载包，解压到 `~/.config/pi/plugins/pi-roam-keep-awake/`，让 `plugin.json` 位于这个目录的顶层。不需要在目录中运行 `npm install`。只用一种安装方式。手动更新时，先把原目录备份到插件目录以外，再重新安装。

### Windows（PowerShell）

```powershell
$folder = "$HOME/.config/pi/plugins/pi-roam-keep-awake"
if (Test-Path $folder) { throw "目录已存在，请先移出备份：$folder" }
$pkg = Invoke-RestMethod 'https://registry.npmjs.org/pi-roam-keep-awake/latest'
$archive = Join-Path $env:TEMP "pi-roam-keep-awake-$([guid]::NewGuid()).tgz"
try {
  Invoke-WebRequest $pkg.dist.tarball -OutFile $archive -UseBasicParsing -ErrorAction Stop
  New-Item -Type Directory -Path $folder -ErrorAction Stop | Out-Null
  & "$env:SystemRoot/System32/tar.exe" -xzf $archive -C $folder --strip-components=1
  if ($LASTEXITCODE) { throw '解压失败' }
} finally {
  Remove-Item $archive -ErrorAction SilentlyContinue
}
```

### macOS（手动安装）

```sh
(
  set -e
  dest="$HOME/.config/pi/plugins/pi-roam-keep-awake"
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fsSL https://registry.npmjs.org/pi-roam-keep-awake/-/pi-roam-keep-awake-0.3.0.tgz -o "$archive"
  mkdir -p "$HOME/.config/pi/plugins"
  mkdir "$dest"
  tar -xzf "$archive" -C "$dest" --strip-components=1
)
```

手动安装后，如果 Roam 已在运行，执行 `pi-roam apply` 加载插件。否则下次启动时自动加载。插件没有设置项，不需要时可在插件页停用。

手动更新后，插件页可能显示“需要安装”，因为 `package.json` 有变化。插件没有需要安装的依赖，可以正常使用，重启 Roam 后提示消失。

## 会话进程意外断开

插件在等待恢复期间继续阻止睡眠。如果 Pi Roam 没有自行恢复，插件会请求启动原会话的进程，最多连续尝试 3 次。仍未恢复时，插件在服务端日志中提示检查会话，并按平时的规则放行。可以打开会话查看最后一步的结果。

插件不会为此发送消息或重新提交命令。Pi Roam 根据保存的进度继续任务，可能重新请求模型并消耗额度。中断的工具调用仍可能报错；重试前请先核对它是否已经生效。

只有插件观察到任务运行期间的意外断开才会尝试恢复。主动停止、归档、等待批准时正常退出的会话，以及插件启动前就已断开的会话，都不会因此重启。

## 额度用完后自动继续

主对话因额度用完而失败，并且报错中的重置时间在 6 小时以内时，插件在重置 1 分钟后向会话发送“之前额度用完了，现在已重置，继续”。会话会在无人操作时继续运行，并继续消耗额度。

- 能识别的重置时间有两种：报错正文中的 `resets_at` 或 `resets_in_seconds`，以及 [Magpie](https://github.com/yetone/magpie) 网关写在文字中的时间。其他报错按普通的停下处理。例如在 Roam 中直接登录 ChatGPT 时，报错里通常没有重置时间。
- 等待期间自己让会话继续，或归档会话后，插件不再发送。
- 会话继续后再次用完额度时，按新的重置时间再等。如果连续 3 次都是继续后 5 分钟内又用完，就不再等。
- 额度重置时 Roam 没有运行的，之后启动 Roam 也不会补发。
- 子代理用完额度时，由主代理决定怎样处理，插件不单独唤醒子代理。

## 限制

- 在 Windows 和使用电池的 Mac 上，合上盖子、按电源键和手动睡眠不受影响，电脑睡眠后运行中的任务可能中断。Mac 接通电源时，这些操作通常只关闭屏幕，等到插件不再阻止睡眠时电脑才睡眠。
- 插件不能唤醒已经睡眠的电脑，这时其他设备通常打不开页面。Mac 睡眠后会不时短暂唤醒，每次通常不到 1 分钟。如果页面在这期间连上，并且 Mac 接着电源，插件会让它保持唤醒。
- 设备上一直显示着远程页面时，电脑一直不会自动睡眠。受邀加入的人打开的页面也算。
- 用 `localhost` 或 `127.0.0.1` 打开的页面都算在本机打开，不会阻止睡眠，包括在其他设备上通过 SSH 端口转发打开的页面。
- 会话在等待定时提醒，或代理已经停下、只有终端命令在运行时，电脑仍会自动睡眠。
- 会话等待批准时，只要页面开着就算在工作。
- 只对运行 Roam 服务的电脑起作用，不影响通过 SSH 等方式连接的其他电脑。
- 使用现代待机（S0）的 Windows 笔记本用电池时，系统会在到达睡眠时间约 5 分钟后忽略防睡眠请求，运行长任务时请接通电源。
- 在 Windows 上，阻止睡眠期间会运行一个隐藏的 PowerShell 进程，约占 70 MB 内存。
- 在 Linux 上可以安装，但不起作用。

### 确认生效

在会话运行或远程页面显示时，查看系统的防睡眠请求：

- Windows：在管理员终端中运行 `powercfg /requests`，`SYSTEM` 下应有 `Pi Roam in use`。
- macOS：运行 `pmset -g assertions`，应有 `caffeinate` 的 `PreventUserIdleSystemSleep` 和 `PreventSystemSleep`。

## 开发

开发使用 Node.js 26.15.1 或更高版本。运行以下命令：

```sh
npm ci --ignore-scripts
npm run check
npm test
```

实现方式、测试和发布流程见[维护说明](https://github.com/PosvdM/pi-roam-keep-awake/blob/main/docs/maintenance.md)。

## 许可证

[GNU AGPL-3.0-or-later](https://github.com/PosvdM/pi-roam-keep-awake/blob/main/LICENSE)
