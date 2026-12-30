import { type Context, type SessionId, withCancel } from "@earendil-works/pi-roam/v1";

/** 先让 Roam 自行恢复。首次进程崩溃后，Roam 有 1 秒的退避。 */
export const GRACE_MS = 2_000;
export const RETRY_MS = 15_000;
export const MAX_ATTEMPTS = 3;
/** 恢复后持续工作这么久，再次崩溃才重新计数。 */
export const STABLE_MS = 5 * 60_000;
/** 与 Roam 启动时的并发限制一致。 */
const AT_ONCE = 4;

type Actions = {
	readonly connected: (session: SessionId) => boolean;
	readonly start: (session: SessionId, context: Context) => Promise<"confirm" | "skip">;
	readonly report: (session: SessionId, error: unknown) => void;
};

type Recovery = {
	attempts: number;
	lastAttempt: number;
	/** 任务恢复或重试用尽后清掉下一步，保留次数以识别反复崩溃。 */
	next?: { at: number; kind: "start" | "confirm" };
	cancel?: () => void;
};

/** 只恢复断开时有任务的进程。等待批准的会话也可能显示忙碌，不能据此启动进程。 */
export class Recoveries {
	readonly #actions: Actions;
	readonly #now: () => number;
	readonly #recoveries = new Map<SessionId, Recovery>();
	#running: ReadonlySet<SessionId> = new Set();

	constructor(actions: Actions, now = () => performance.now()) {
		this.#actions = actions;
		this.#now = now;
	}

	/** 任务标记和进程连接一起消失，才是意外中断。正常停下时，先撤销标记，空闲一段时间后进程才退出。 */
	observe(running: ReadonlySet<SessionId>, busy: ReadonlySet<SessionId>, stopping: (id: SessionId) => boolean): void {
		for (const [id, state] of this.#recoveries) {
			if (running.has(id) || stopping(id)) {
				state.next = undefined;
				state.cancel?.();
			}
		}
		for (const id of this.#running) {
			if (running.has(id) || !busy.has(id) || stopping(id) || this.#actions.connected(id)) continue;
			const last = this.#recoveries.get(id);
			const now = this.#now();
			const attempts = last && now - last.lastAttempt < STABLE_MS ? last.attempts : 0;
			if (attempts >= MAX_ATTEMPTS) {
				this.#actions.report(id, new Error("会话进程恢复后反复退出"));
				continue;
			}
			this.#recoveries.set(id, {
				attempts,
				lastAttempt: last?.lastAttempt ?? 0,
				next: { at: now + GRACE_MS, kind: "start" },
			});
		}
		this.#running = running;
	}

	/** 停止、完成或归档后，不再恢复这次工作。 */
	retain(busy: ReadonlySet<SessionId>): void {
		for (const [id, state] of this.#recoveries) {
			if (busy.has(id)) continue;
			state.cancel?.();
			this.#recoveries.delete(id);
		}
	}

	get pending(): boolean {
		return [...this.#recoveries.values()].some(({ next }) => next !== undefined);
	}

	/** 由服务端定期调用，上一轮结束后才开始下一轮。 */
	async check(context: Context): Promise<void> {
		const queue = [...this.#recoveries.keys()];
		const run = async () => {
			for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
				const state = this.#recoveries.get(id);
				if (state) await this.#checkOne(id, state, context);
			}
		};
		await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, run));
	}

	async #checkOne(id: SessionId, state: Recovery, context: Context): Promise<void> {
		const next = state.next;
		if (!next || this.#now() < next.at || context.abortSignal?.aborted) return;
		// 握手和 SessionStart 都可能早于任务登记。若一直没登记，等到下次重试前再核对连接。
		// 仍在线时可能已转为等待批准，不再跟踪它后续的空闲退出。
		if (this.#actions.connected(id)) {
			state.next = next.kind === "confirm" ? undefined : { at: this.#now() + RETRY_MS, kind: "confirm" };
			return;
		}
		if (state.attempts >= MAX_ATTEMPTS) {
			state.next = undefined;
			this.#actions.report(id, new Error("会话进程在登记任务前再次断开"));
			return;
		}
		state.attempts++;
		state.lastAttempt = this.#now();
		const scope = withCancel(context);
		state.cancel = scope.cancel;
		try {
			const result = await this.#actions.start(id, scope.context);
			if (scope.context.abortSignal?.aborted) return;
			state.next = result === "skip" ? undefined : { at: this.#now() + RETRY_MS, kind: "confirm" };
		} catch (error) {
			if (scope.context.abortSignal?.aborted) return;
			if (state.attempts < MAX_ATTEMPTS) state.next = { at: this.#now() + RETRY_MS, kind: "start" };
			else {
				state.next = undefined;
				this.#actions.report(id, error);
			}
		} finally {
			scope.cancel();
			state.cancel = undefined;
		}
	}
}
