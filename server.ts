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
	type SessionId,
	sleep,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, serveSelections, Things, WorkerRunners } from "@earendil-works/pi-roam/v1/server";
import { SessionStart } from "@earendil-works/pi-roam/v1/sessions";
import { mainFailure, resume } from "./conversation.ts";
import { Keeper } from "./keeper.ts";
import { keepAwakePlugin } from "./plugin.ts";
import { acquirers } from "./power.ts";
import { GRACE_MS, Recoveries } from "./recovery.ts";
import { RemotePage } from "./remote-page.ts";
import { ActiveSessions, busySessions, failedSessions } from "./running.ts";
import { QuotaWaits } from "./waits.ts";
import { WorkerSignal } from "./work.ts";

/** 定时检查会话进程是否还连接着、保持时间是否到期和额度是否重置。 */
const CHECK_MS = 15_000;

/** 重新加载插件时，旧实例推迟多久放行，等新实例重新申请。中间出现空档时，电脑可能立即睡眠。 */
const HANDOVER_MS = 30_000;

/** 读取或唤醒一个会话最多等多久，避免一个会话没有响应时拖住其他会话。 */
const CALL_MS = 30_000;

export default defineFacet((host) => {
	// 不支持的系统上也要提供，否则页面会一直等待。
	host.serve(RemotePage, () => ({}), {
		admit: (_params, principal) => constant(principal.kind === "person" ? allow({}) : deny("只供页面使用")),
	});
	host.serve(WorkerSignal, () => ({}), {
		admit: (_params, principal) => constant(principal.kind === "worker" ? allow({}) : deny("只供会话进程使用")),
	});
	const acquire = acquirers[process.platform];
	if (!acquire) return;
	serveSelections(host, [ActiveSessions]);
	contribute(host, keepAwakePlugin.id("keeper"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const runners = self.registry(WorkerRunners);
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
		let busy = new Set<SessionId>();
		const connected = (id: SessionId) => runtime.value.currentWorker(id) !== undefined;
		const recoveries = new Recoveries({
			connected,
			start: (session, context) =>
				asServer(async (ctx) => {
					const things = await ctx.get(Things, {});
					const [row] = await things.archivedOf({ workspaces: [session] }, ctx);
					if (!row || row.archived || !busy.has(session)) return "skip" as const;
					// 与 Roam 启动时一样，只请求会话进程，不发送消息或重放工具调用。
					if (!connected(session)) await ctx.get(SessionStart, { session });
					return "confirm" as const;
				}, context),
			report: (id, error) => reportError(`防睡眠：无法恢复会话 ${id}，请打开会话检查`, error),
		});
		const pages = host.references(RemotePage);
		const recovering = self.writable(false);
		const update = () => {
			recovering.set(recoveries.pending);
			keeper.value.update(pages.value.length > 0 || waits.waiting || recovering.value || [...busy].some(connected));
		};
		// 单独等待，避免模型额度检查和会话进程启动相互阻塞。
		self.on(recovering, async (_, ctx) => {
			while (recoveries.pending) {
				await sleep(GRACE_MS, ctx);
				await recoveries.check(ctx);
				update();
			}
		});
		self.on(host.references(WorkerSignal), async ({ value }) => {
			const running = new Set<SessionId>();
			for (const { params, principal } of value) {
				if (params.kind === "task" && principal?.kind === "worker") running.add(principal.session);
			}
			// 运行器主动关闭进程时，连接也会断开。退出完成后它就会从运行器列表中消失。
			const states = runners.value?.state();
			// 连接关闭时，Roam 在处理完引用的撤销后才清除 currentWorker。
			await Promise.resolve();
			recoveries.observe(running, busy, (id) => states?.[id]?.status === "stopping");
			update();
		});
		self.on(pages, update);
		self.on(sessions.list, async ({ value }) => {
			rows = value.rows;
			busy = new Set(busySessions(rows));
			recoveries.retain(busy);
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
