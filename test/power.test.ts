import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { acquirers, holdWith, powershell } from "../power.ts";
import { until } from "./fixture.ts";

const acquire = acquirers[process.platform];

/** 申请后应有的请求。`SYSTEM` 是 Windows 的总状态。 */
const REQUESTS = process.platform === "darwin" ? ["PreventSystemSleep", "PreventUserIdleSystemSleep"] : ["SYSTEM"];

/** 系统中的防睡眠请求。macOS 只看本进程的；Windows 按进程查看需要管理员权限，所以看所有程序的总状态。 */
function requests(): string[] {
	if (process.platform === "darwin") {
		const assertions = execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" });
		const ours = new RegExp(`(\\w+) named: .*\\n\\s*Details: .*Process ID ${process.pid}\\b`, "g");
		return [...assertions.matchAll(ours)].map(([, type]) => type!).sort();
	}
	const [command, args, env] = powershell(`
Add-Type -Namespace Test -Name Power -MemberDefinition @'
[DllImport("powrprof.dll")]
public static extern uint CallNtPowerInformation(int level, IntPtr input, uint inputSize, out uint output, uint outputSize);
'@
$state = [uint32]0
[void][Test.Power]::CallNtPowerInformation(16, [IntPtr]::Zero, 0, [ref]$state, 4)
$state -band 1
`);
	const state = execFileSync(command, args, { env, encoding: "utf8", windowsHide: true }).trim();
	return state === "1" ? ["SYSTEM"] : [];
}

it("申请后系统不自动睡眠，放行后恢复", { skip: !acquire && "只支持 Windows 和 macOS" }, async (t) => {
	if (requests().length > 0) return t.skip("其他程序正在阻止睡眠，无法判断");
	const errors: Error[] = [];
	const release = acquire!((error) => errors.push(error));
	t.after(release);
	await until("申请生效", () => requests().length === REQUESTS.length);
	assert.deepEqual(requests(), REQUESTS);
	release();
	await until("放行", () => requests().length === 0);
	assert.deepEqual(errors, []);
});

it("进程自己退出时报告原因", async () => {
	const fail = holdWith(process.execPath, ["-e", "console.error('没有权限'); process.exitCode = 3"]);
	const error = await new Promise<Error>((resolve) => fail(resolve));
	assert.match(error.message, /3.*没有权限/s);
});

it("程序不存在时报告错误", async () => {
	const error = await new Promise<Error>((resolve) => holdWith("pi-roam-no-such-program", [])(resolve));
	assert.match(error.message, /ENOENT/);
});
