import {
	allow,
	awaitWithContext,
	type Context,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	reportError,
	SelectionList,
	type SelectionRow,
	sleep,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { mainFailure, resume } from "./conversation.ts";
import { Keeper } from "./keeper.ts";
import { keepAwakePlugin } from "./plugin.ts";
import { acquirers } from "./power.ts";
import { RemotePage } from "./remote-page.ts";
import { ActiveSessions, busySessions, failedSessions } from "./running.ts";
import { QuotaWaits } from "./waits.ts";

/** 会话进程退出、保持时间到期和额度重置都没有通知，需要定时检查。 */
const CHECK_MS = 15_000;

/** 重新加载插件时，旧实例推迟多久放行，等新实例重新申请。中间出现空档时，电脑可能立即睡眠。 */
const HANDOVER_MS = 30_000;

/** 读取或唤醒一个会话最多等多久，避免一个会话没有响应时拖住其他会话。 */
const CALL_MS = 30_000;

export default defineFacet((host) => {
	// 不支持的系统上也要提供，否则页面会因为等不到它而报错。
	host.serve(RemotePage, () => ({}), {
		admit: (_params, principal) => constant(principal.kind === "person" ? allow({}) : deny("只供页面使用")),
	});
	const acquire = acquirers[process.platform];
	if (!acquire) return;
	serveSelections(host, [ActiveSessions]);
	contribute(host, keepAwakePlugin.id("keeper"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const sessions = self.get(SelectionList, {
			screen: keepAwakePlugin.id("keeper"),
			selection: ActiveSessions.name,
			workspace: PI_WORKSPACE,
		});
		const keeper = self.open(
			async () => new Keeper(acquire, (error) => reportError("防睡眠请求失效，1 分钟后重试", error)),
			(keeper, { kind }) => {
				if (kind === "reload") setTimeout(() => keeper.release(), HANDOVER_MS);
				else keeper.release();
			},
		);
		/** 以服务端身份运行 `call`。 */
		const asServer = <T>(call: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context) => {
			const signals = [AbortSignal.timeout(CALL_MS), context.abortSignal].filter((signal) => signal !== undefined);
			return runtime.value.host.root(call, withAbortSignal(AbortSignal.any(signals), context));
		};
		const waits = new QuotaWaits({
			read: (session, context) => asServer((ctx) => mainFailure(session, ctx), context),
			wake: (session, failure, context) => asServer((ctx) => resume(session, failure, ctx), context),
			report: (error) => reportError("读取限额报错或唤醒会话时出错", error),
		});
		let rows: readonly SelectionRow[] = [];
		const listed = Promise.withResolvers<void>();
		// 等待批准和进程崩溃的会话仍显示有代理在工作，但会话进程已经退出，所以还要核对进程是否连着。
		const working = () => busySessions(rows).some((id) => runtime.value.currentWorker(id) !== undefined);
		const pages = host.references(RemotePage);
		const update = () => keeper.value.update(pages.value.length > 0 || waits.waiting || working());
		self.on(pages, update);
		self.on(sessions.list, async ({ value }) => {
			rows = value.rows;
			listed.resolve();
			update();
		});
		self.onLive(async (ctx) => {
			await awaitWithContext(listed.promise, ctx);
			for (;;) {
				await waits.check(failedSessions(rows), ctx);
				update();
				await sleep(CHECK_MS, ctx);
			}
		});
	});
});
