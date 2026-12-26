import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import { type Failure, wakeTime } from "./quota.ts";

/** 唤醒后在这段时间内又失败，算作没有恢复。 */
export const RELAPSE_MS = 5 * 60_000;

/** 连续唤醒这么多次都没有恢复，就不再等。 */
export const MAX_WAKES = 3;

/** 读取报错或唤醒出错后，隔多久重试。 */
export const RETRY_MS = 60_000;

/** 连续出错这么多次就不再等，避免一直阻止睡眠。 */
export const MAX_ERRORS = 3;

/** 没有在等的会话隔多久重读一次报错。两次失败之间可能没有新消息，从 `messageAt` 看不出来。 */
export const REREAD_MS = 5 * 60_000;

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
	/** 第一次读到这条报错时的内容和时间。 */
	readonly failure?: Failure;
	/** 读取或唤醒连续出错的次数。 */
	readonly errors?: number;
};

/** 一个会话最近一次唤醒。 */
type Wake = {
	/** 针对哪次失败，值为失败的时间。 */
	readonly failedAt: number;
	readonly at: number;
	/** 连续第几次。 */
	readonly times: number;
};

/** 等额度用完的会话到重置时间，再让它们继续。 */
export class QuotaWaits {
	readonly #actions: Actions;
	readonly #now: () => number;
	readonly #stops = new Map<SessionId, Stop>();
	readonly #wakes = new Map<SessionId, Wake>();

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
		const next = (stop: Omit<Stop, "messageAt">) => {
			this.#stops.set(session, { messageAt, ...stop });
		};
		try {
			// 到时间后也要重读：失败后的自动压缩可能再次失败，给出更晚的重置时间。
			const read = await this.#actions.read(session, context);
			// 报错没变时沿用第一次读到的时间。失败后手动压缩会让读到的时间变新，旧报错里没写日期的时间会因此算成今天的。
			const failure = read && read.detail === known?.failure?.detail ? known.failure : read;
			const wakeAt = failure && this.#wakeTime(session, failure);
			if (failure && wakeAt !== undefined) {
				if (this.#now() < wakeAt) return next({ waiting: true, checkAt: wakeAt, failure });
				// 没有等过就已到时间的，是插件启动前停下的旧会话，不唤醒。
				if (waited) await this.#wake(session, failure, context);
			}
			next({ waiting: false, checkAt: this.#now() + REREAD_MS, failure });
		} catch (error) {
			if (context.abortSignal?.aborted) return;
			this.#actions.report(error);
			const errors = (known?.errors ?? 0) + 1;
			const retry = errors < MAX_ERRORS;
			const checkAt = this.#now() + (retry ? RETRY_MS : REREAD_MS);
			next({ waiting: waited && retry, checkAt, failure: known?.failure, errors });
		}
	}

	#wakeTime(session: SessionId, failure: Failure): number | undefined {
		return this.#relapses(session, failure) < MAX_WAKES ? wakeTime(failure) : undefined;
	}

	/** 到这次失败为止，连续唤醒了几次都没有恢复。 */
	#relapses(session: SessionId, failure: Failure): number {
		const last = this.#wakes.get(session);
		if (last === undefined || failure.at - last.at >= RELAPSE_MS) return 0;
		// 同一次失败再次发送是出错后的重试，不多算一次。
		return last.failedAt === failure.at ? last.times - 1 : last.times;
	}

	async #wake(session: SessionId, failure: Failure, context: Context): Promise<void> {
		const times = this.#relapses(session, failure) + 1;
		this.#wakes.set(session, { failedAt: failure.at, at: this.#now(), times });
		await this.#actions.wake(session, failure, context);
	}
}
