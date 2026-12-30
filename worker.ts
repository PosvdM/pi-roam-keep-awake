import { contribute, defineFacet, type Reference, until } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { keepAwakePlugin } from "./plugin.ts";
import { WorkerSignal } from "./work.ts";

export default defineFacet((host) => {
	contribute(host, keepAwakePlugin.id("work"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		// 运行器在任务登记前主动关闭进程时，服务端也要收到撤销通知，才能及时取消恢复。
		self.get(WorkerSignal, { kind: "worker" });
		self.onLive(async (ctx) => {
			for (;;) {
				const open = (await until(harness, (value) => value !== undefined, ctx))!;
				let held: Reference<typeof WorkerSignal> | undefined;
				// 和 Roam 的 harness 一样，只看可执行的任务和定时唤醒。仅等待批准时两者都没有。
				const update = async () => {
					if (open !== harness.value || open.closing || ctx.abortSignal?.aborted) return;
					if (open.active.value || open.deadline.value.wakeAt !== undefined) {
						held ??= runtime.value.host.hold(WorkerSignal, { kind: "task" }, ctx);
					} else {
						held?.release();
						held = undefined;
					}
				};
				const stops: (() => Promise<unknown>)[] = [];
				try {
					for (const source of [open.active, open.deadline]) {
						const watch = await source.watch(ctx);
						stops.push(() => watch.stop());
						watch.start(update);
					}
					await update();
					await until(harness, (value) => value !== open, ctx);
				} finally {
					held?.release();
					await Promise.all(stops.map((stop) => stop()));
				}
			}
		});
	});
});
