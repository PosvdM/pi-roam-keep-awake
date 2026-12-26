import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type SessionId } from "@earendil-works/pi-roam/v1";
import type { Failure } from "../quota.ts";
import { WAKE_DELAY_MS } from "../quota.ts";
import { MAX_ERRORS, MAX_WAKES, QuotaWaits, RELAPSE_MS, REREAD_MS, RETRY_MS } from "../waits.ts";

const session = "session" as SessionId;
const START = Date.parse("2026-12-26T07:00:00Z");
const HOUR = 3_600_000;

/** 由测试推进时间的 QuotaWaits，`log` 依次记录唤醒和报错。 */
function setUp() {
	const log: string[] = [];
	let now = START;
	let failure: Failure | undefined;
	let messageAt = 0;
	let broken: "读取" | "发送" | undefined;
	const waits = new QuotaWaits(
		{
			read: async () => {
				if (broken === "读取") throw new Error("读取失败");
				return failure;
			},
			wake: async () => {
				if (broken === "发送") throw new Error("发送失败");
				log.push("唤醒");
			},
			report: (error) => log.push((error as Error).message),
		},
		() => now,
	);
	return {
		log,
		waits,
		/** 会话收到消息后因额度用完失败，`reset` 毫秒后重置。 */
		fail(reset: number) {
			messageAt = now;
			failure = { detail: `{"resets_in_seconds":${reset / 1000}}`, at: now };
		},
		/** 会话收到消息后因断网失败。 */
		failOffline() {
			messageAt = now;
			failure = { detail: "fetch failed", at: now };
		},
		/** 失败后没有新消息，报错变了。 */
		failAgain(reset: number) {
			failure = { detail: `{"resets_in_seconds":${reset / 1000}}`, at: now };
		},
		/** 失败后手动压缩，报错没变，读到的失败时间变新。 */
		compact() {
			if (failure) failure = { ...failure, at: now };
		},
		/** 会话在正常运行或已停下。 */
		recover() {
			failure = undefined;
		},
		/** 让读取或发送一直失败，不写时恢复正常。 */
		breakDown(what?: "读取" | "发送") {
			broken = what;
		},
		/** 过 `ms` 毫秒后检查一次，返回是否还在等。 */
		async after(ms: number) {
			now += ms;
			await waits.check(failure ? new Map([[session, messageAt]]) : new Map(), context);
			return waits.waiting;
		},
	};
}

it("等到重置 1 分钟后唤醒一次", async () => {
	const { log, fail, after } = setUp();
	fail(HOUR);
	assert.equal(await after(0), true);
	assert.equal(await after(HOUR + WAKE_DELAY_MS - 1), true);
	assert.deepEqual(log, []);
	assert.equal(await after(1), false);
	await after(HOUR);
	assert.deepEqual(log, ["唤醒"]);
});

it("等待期间会话已经继续时不唤醒", async () => {
	const { log, fail, recover, after } = setUp();
	fail(HOUR);
	await after(0);
	recover();
	assert.equal(await after(1000), false);
	await after(2 * HOUR);
	assert.deepEqual(log, []);
});

it("启动时已经过了重置时间的旧会话不唤醒", async () => {
	const { log, fail, after } = setUp();
	fail(HOUR);
	assert.equal(await after(HOUR + WAKE_DELAY_MS), false);
	await after(HOUR);
	assert.deepEqual(log, []);
});

it("旧会话被手动压缩后不唤醒", async () => {
	const { log, fail, compact, after } = setUp();
	fail(HOUR);
	assert.equal(await after(2 * HOUR), false);
	compact();
	assert.equal(await after(REREAD_MS), false);
	await after(2 * HOUR);
	assert.deepEqual(log, []);
});

it("电脑睡过重置时间时，醒来后唤醒", async () => {
	const { log, fail, after } = setUp();
	fail(HOUR);
	await after(0);
	await after(10 * HOUR);
	assert.deepEqual(log, ["唤醒"]);
});

it("到时间时报错换成了更晚的重置时间，继续等", async () => {
	const { log, fail, failAgain, after } = setUp();
	fail(HOUR);
	await after(0);
	await after(1000);
	failAgain(2 * HOUR);
	assert.equal(await after(HOUR + WAKE_DELAY_MS), true);
	assert.deepEqual(log, []);
	await after(HOUR);
	assert.deepEqual(log, ["唤醒"]);
});

it("没有新消息但又因额度用完而失败时，几分钟内开始等", async () => {
	const { log, failOffline, failAgain, after } = setUp();
	failOffline();
	assert.equal(await after(0), false);
	failAgain(HOUR);
	assert.equal(await after(REREAD_MS), true);
	await after(HOUR);
	assert.deepEqual(log, ["唤醒"]);
});

it("连续 3 次唤醒后很快又失败时不再等", async () => {
	const { log, fail, after } = setUp();
	fail(HOUR);
	await after(0);
	for (let times = 1; times <= MAX_WAKES; times++) {
		await after(HOUR + WAKE_DELAY_MS);
		assert.equal(log.length, times);
		fail(HOUR);
		assert.equal(await after(1000), times < MAX_WAKES);
	}
	await after(2 * HOUR);
	assert.equal(log.length, MAX_WAKES);
});

it("唤醒后运行过一段时间再用完额度时，重新计次数", async () => {
	const { log, fail, recover, after } = setUp();
	for (let times = 1; times <= MAX_WAKES * 2; times++) {
		fail(HOUR);
		assert.equal(await after(0), true);
		await after(HOUR + WAKE_DELAY_MS);
		assert.equal(log.length, times);
		recover();
		await after(RELAPSE_MS);
	}
});

it("唤醒出错时每分钟重试，重试不计入连续次数", async () => {
	const { log, fail, breakDown, after } = setUp();
	fail(HOUR);
	await after(0);
	breakDown("发送");
	assert.equal(await after(HOUR + WAKE_DELAY_MS), true);
	assert.equal(await after(RETRY_MS - 1), true);
	assert.deepEqual(log, ["发送失败"]);
	assert.equal(await after(1), true);
	breakDown();
	assert.equal(await after(RETRY_MS), false);
	assert.deepEqual(log, ["发送失败", "发送失败", "唤醒"]);
	fail(HOUR);
	assert.equal(await after(1000), true);
});

for (const what of ["读取", "发送"] as const)
	it(`${what}连续出错 3 次后不再等`, async () => {
		const { log, fail, breakDown, after } = setUp();
		fail(HOUR);
		await after(0);
		breakDown(what);
		const waiting = [await after(HOUR + WAKE_DELAY_MS)];
		while (waiting.length < MAX_ERRORS) waiting.push(await after(RETRY_MS));
		assert.deepEqual(waiting, [true, true, false]);
		breakDown();
		await after(2 * HOUR);
		assert.deepEqual(log, Array(MAX_ERRORS).fill(`${what}失败`));
	});
