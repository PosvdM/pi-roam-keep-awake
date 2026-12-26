import {
	contribute,
	defineFacet,
	PI_WORKSPACE,
	reportError,
	SelectionList,
	type SessionId,
	sleep,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { Keeper } from "./keeper.ts";
import { keepAwakePlugin } from "./plugin.ts";
import { acquirers } from "./power.ts";
import { BusySessions, busySessions } from "./running.ts";

/** 会话进程退出和保持时间到期都没有通知，需要定时检查。 */
const CHECK_MS = 15_000;

export default defineFacet((host) => {
	const acquire = acquirers[process.platform];
	if (!acquire) return;
	serveSelections(host, [BusySessions]);
	contribute(host, keepAwakePlugin.id("keeper"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const sessions = self.get(SelectionList, {
			screen: keepAwakePlugin.id("keeper"),
			selection: BusySessions.name,
			workspace: PI_WORKSPACE,
		});
		const keeper = self.open(
			async () => new Keeper(acquire, (error) => reportError("防睡眠请求失效，1 分钟后重试", error)),
			(keeper) => keeper.release(),
		);
		let busy: SessionId[] = [];
		// 等待批准和进程崩溃的会话仍显示有代理在工作，但会话进程已经退出，所以还要核对进程是否连着。
		const check = () => keeper.value.update(busy.some((id) => runtime.value.currentWorker(id) !== undefined));
		self.on(sessions.list, async ({ value }) => {
			busy = busySessions(value.rows);
			check();
		});
		self.onLive(async (ctx) => {
			for (;;) {
				await sleep(CHECK_MS, ctx);
				check();
			}
		});
	});
});
