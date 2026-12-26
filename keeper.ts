/** 申请阻止系统睡眠，返回放行函数。申请失败或请求中途失效时调用一次 `onLost`，放行后不再调用。 */
export type Acquire = (onLost: (error: Error) => void) => () => void;

/**
 * 全部停下后继续阻止睡眠的时间。Windows 11 和 macOS 放行后不会重新计时：无人操作的时间已经超过系统的睡眠设置时，
 * 放行后会立即睡眠，所以要留出查看结果和继续对话的时间。
 */
export const LINGER_MS = 10 * 60_000;

/** 请求失效后，隔多久重新申请。 */
export const RETRY_MS = 60_000;

/** 有代理在工作时阻止系统睡眠，全部停下 `LINGER_MS` 后放行。 */
export class Keeper {
	readonly #acquire: Acquire;
	readonly #report: (error: Error) => void;
	readonly #now: () => number;
	#release: (() => void) | undefined;
	#lastRunning = Number.NEGATIVE_INFINITY;
	#retryAt = Number.NEGATIVE_INFINITY;

	/** `now` 须是单调时钟，避免系统时间调整影响计时。 */
	constructor(acquire: Acquire, report: (error: Error) => void, now = () => performance.now()) {
		this.#acquire = acquire;
		this.#report = report;
		this.#now = now;
	}

	/** 按现在是否有代理在工作来申请或放行。状态没有变化时也要定期调用，否则到时间后不会放行。 */
	update(running: boolean): void {
		const now = this.#now();
		if (running) this.#lastRunning = now;
		if (now - this.#lastRunning >= LINGER_MS) this.release();
		else if (!this.#release && now >= this.#retryAt) {
			this.#release = this.#acquire((error) => {
				this.#release = undefined;
				this.#retryAt = this.#now() + RETRY_MS;
				this.#report(error);
			});
		}
	}

	/** 立即放行。 */
	release(): void {
		this.#release?.();
		this.#release = undefined;
	}
}
