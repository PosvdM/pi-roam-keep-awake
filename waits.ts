import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import { type Failure, wakeTime } from "./quota.ts";

/** 唤醒后在这段时间内又失败，算作没有恢复。 */
export const RELAPSE_MS = 5 * 60_000;

/** 连续唤醒这么多次都没有恢复，就不再等。 */
export const MAX_WAKES = 3;

/** 读取报错或唤醒出错后，隔多久重试。 */
export const RETRY_MS = 60_000;

/** `QuotaWaits` 对会话的操作。 */
export type Actions = {
	/** 读主对话这次失败的报错。主对话没有失败时没有。 */
	readonly read: (session: SessionId, context: Context) => Promise<Failure | undefined>;
	/** 让会话继续。 */
	readonly wake: (session: SessionId, failure: Failure, context: Context) => Promise<void>;
	readonly report: (error: unknown) => void;
};

/** 主对话失败的会话。 */
type Stop = {
	/** 最后一条消息的时间。变化说明又运行过，要重新读报错。 */
	readonly messageAt: number;
	/** 是否在等额度重置。 */
	readonly waiting: boolean;
	/** 下次读报错的时间。 */
	readonly checkAt: number;
};

/** 等额度用完的会话到重置时间，再让它们继续。 */
export class QuotaWaits {
	readonly #actions: Actions;
	readonly #now: () => number;
	readonly #stops = new Map<SessionId, Stop>();
	readonly #wakes = new Map<SessionId, { readonly at: number; readonly times: number }>();

	constructor(actions: Actions, now = Date.now) {
		this.#actions = actions;
		this.#now = now;
	}

	/** 是否有会话在等额度重置。 */
	get waiting(): boolean {
		return [...this.#stops.values()].some(({ waiting }) => waiting);
	}

	/** 定期调用，唤醒到时间的会话。`failed` 是主对话失败的会话，值为最后一条消息的时间。 */
	async check(failed: ReadonlyMap<SessionId, number>, context: Context): Promise<void> {
		for (const session of this.#stops.keys()) if (!failed.has(session)) this.#stops.delete(session);
		await Promise.all([...failed].map(([session, messageAt]) => this.#checkOne(session, messageAt, context)));
	}

	async #checkOne(session: SessionId, messageAt: number, context: Context): Promise<void> {
		const last = this.#stops.get(session);
		const known = last?.messageAt === messageAt ? last : undefined;
		if (known && this.#now() < known.checkAt) return;
		const waited = known?.waiting ?? false;
		const next = (waiting: boolean, checkAt: number) => this.#stops.set(session, { messageAt, waiting, checkAt });
		try {
			// 到时间后也要重读：失败后的自动压缩可能再次失败，给出更晚的重置时间。
			const failure = await this.#actions.read(session, context);
			const wakeAt = failure && this.#wakeTime(session, failure);
			const now = this.#now();
			if (failure === undefined || wakeAt === undefined) next(false, Number.POSITIVE_INFINITY);
			else if (now < wakeAt) next(true, wakeAt);
			else {
				// 没有等过就已到时间的，是插件启动前停下的旧会话，不唤醒。
				if (waited) await this.#wake(session, failure, context);
				next(false, Number.POSITIVE_INFINITY);
			}
		} catch (error) {
			if (context.abortSignal?.aborted) return;
			this.#actions.report(error);
			next(waited, this.#now() + RETRY_MS);
		}
	}

	#wakeTime(session: SessionId, failure: Failure): number | undefined {
		return this.#relapses(session, failure) < MAX_WAKES ? wakeTime(failure) : undefined;
	}

	/** 到这次失败为止，连续唤醒了几次都没有恢复。 */
	#relapses(session: SessionId, failure: Failure): number {
		const last = this.#wakes.get(session);
		return last && failure.at - last.at < RELAPSE_MS ? last.times : 0;
	}

	async #wake(session: SessionId, failure: Failure, context: Context): Promise<void> {
		this.#wakes.set(session, { at: this.#now(), times: this.#relapses(session, failure) + 1 });
		await this.#actions.wake(session, failure, context);
	}
}
