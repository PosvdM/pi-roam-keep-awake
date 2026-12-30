import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type SessionId } from "@earendil-works/pi-roam/v1";
import { GRACE_MS, MAX_ATTEMPTS, RETRY_MS, Recoveries, STABLE_MS } from "../recovery.ts";

const session = "one" as SessionId;
const other = "two" as SessionId;
const both = new Set([session, other]);

function setup(start: (id: SessionId) => Promise<void> = async () => {}) {
	let now = 0;
	const connected = new Set<SessionId>();
	const attempts: SessionId[] = [];
	const errors: SessionId[] = [];
	const recoveries = new Recoveries(
		{
			connected: (id) => connected.has(id),
			start: async (id) => {
				attempts.push(id);
				await start(id);
				return "confirm";
			},
			report: (id) => errors.push(id),
		},
		() => now,
	);
	const observe = (running: SessionId[]) => recoveries.observe(new Set(running), both, () => false);
	const crash = () => {
		observe([session]);
		observe([]);
	};
	const after = (ms: number) => {
		now += ms;
		return recoveries.check(context);
	};
	return { recoveries, connected, attempts, errors, observe, crash, after };
}

it("启动时不碰旧会话；等待批准时先撤销任务标记，随后空闲退出也不重启", async () => {
	const { recoveries, connected, attempts, observe, after } = setup();
	observe([]);
	await after(GRACE_MS);
	connected.add(session);
	observe([session]);
	observe([]);
	connected.clear();
	await after(STABLE_MS);
	assert.deepEqual(attempts, []);
	assert.equal(recoveries.pending, false);
});

it("只恢复仍在工作且没有自行重连的进程", async () => {
	const { recoveries, connected, attempts, observe, after } = setup();
	observe([session, other]);
	observe([]);
	assert.equal(recoveries.pending, true);
	await after(GRACE_MS - 1);
	assert.deepEqual(attempts, []);
	connected.add(other);
	await after(1);
	assert.deepEqual(attempts, [session]);
	assert.equal(recoveries.pending, true);
	observe([session, other]);
	assert.equal(recoveries.pending, false);
	connected.clear();
	observe([]);
	recoveries.retain(new Set());
	await after(GRACE_MS);
	assert.deepEqual(attempts, [session]);
});

it("每次启动都在登记任务前崩溃，用尽次数后报告并放行", async () => {
	const { recoveries, errors, attempts, crash, after } = setup();
	crash();
	await after(GRACE_MS);
	for (let n = 1; n <= MAX_ATTEMPTS; n++) {
		await after(RETRY_MS - 1);
		assert.equal(attempts.length, n);
		assert.equal(recoveries.pending, true);
		await after(1);
	}
	await after(RETRY_MS);
	assert.equal(attempts.length, MAX_ATTEMPTS);
	assert.deepEqual(errors, [session]);
	assert.equal(recoveries.pending, false);
});

it("自行重连后在登记任务前断开也会恢复，持续在线但没有任务时结束确认", async () => {
	const { recoveries, connected, attempts, errors, crash, after } = setup();
	crash();
	connected.add(session);
	await after(GRACE_MS);
	assert.deepEqual(attempts, []);
	assert.equal(recoveries.pending, true);
	connected.clear();
	await after(RETRY_MS);
	assert.deepEqual(attempts, [session]);
	connected.add(session);
	await after(RETRY_MS);
	assert.equal(recoveries.pending, false);
	connected.clear();
	await after(RETRY_MS);
	assert.deepEqual(attempts, [session]);
	assert.deepEqual(errors, []);
});

it("确认期间运行器主动关闭进程，不再启动", async () => {
	const { recoveries, attempts, crash, after } = setup();
	crash();
	await after(GRACE_MS);
	recoveries.observe(new Set(), both, (id) => id === session);
	await after(RETRY_MS);
	assert.deepEqual(attempts, [session]);
	assert.equal(recoveries.pending, false);
});

it("启动失败后定时重试，用尽次数后报告并放行", async () => {
	const { recoveries, errors, attempts, crash, after } = setup(async () => {
		throw new Error("启动失败");
	});
	crash();
	await after(GRACE_MS);
	await after(RETRY_MS - 1);
	assert.equal(attempts.length, 1);
	assert.equal(recoveries.pending, true);
	for (let i = 0; i < MAX_ATTEMPTS; i++) await after(RETRY_MS);
	assert.equal(attempts.length, MAX_ATTEMPTS);
	assert.deepEqual(errors, [session]);
	assert.equal(recoveries.pending, false);
});

it("进程启动后反复崩溃也受次数限制，稳定工作后重新计数", async () => {
	const { recoveries, errors, attempts, observe, crash, after } = setup();
	for (let i = 0; i <= MAX_ATTEMPTS; i++) {
		crash();
		await after(GRACE_MS);
	}
	assert.equal(attempts.length, MAX_ATTEMPTS);
	assert.deepEqual(errors, [session]);
	assert.equal(recoveries.pending, false);
	observe([session]);
	await after(STABLE_MS);
	observe([]);
	await after(GRACE_MS);
	assert.equal(attempts.length, MAX_ATTEMPTS + 1);
});

it("同时最多启动四个会话，归档跳过的会话不等确认", async () => {
	const busy = new Set(Array.from({ length: 6 }, (_, i) => String(i) as SessionId));
	const gate = Promise.withResolvers<void>();
	let now = 0;
	let calls = 0;
	const recoveries = new Recoveries(
		{
			connected: () => false,
			start: async () => {
				calls++;
				await gate.promise;
				return "skip";
			},
			report: () => assert.fail("不应报错"),
		},
		() => now,
	);
	recoveries.observe(busy, busy, () => false);
	recoveries.observe(new Set(), busy, () => false);
	now += GRACE_MS;
	const check = recoveries.check(context);
	assert.equal(calls, 4);
	gate.resolve();
	await check;
	assert.equal(calls, busy.size);
	assert.equal(recoveries.pending, false);
});

it("启动请求返回前已登记任务，不再等待确认", async () => {
	const attempt = Promise.withResolvers<void>();
	const { recoveries, attempts, crash, observe, after } = setup(() => attempt.promise);
	crash();
	const check = after(GRACE_MS);
	observe([session]);
	attempt.resolve();
	await check;
	assert.equal(recoveries.pending, false);
	await after(RETRY_MS);
	assert.deepEqual(attempts, [session]);
});

it("启动中会话已停止，迟到的失败不再触发重试", async () => {
	const attempt = Promise.withResolvers<void>();
	const { recoveries, errors, attempts, crash, after } = setup(() => attempt.promise);
	crash();
	const check = after(GRACE_MS);
	recoveries.retain(new Set());
	attempt.reject(new Error("任务已停止"));
	await check;
	await after(RETRY_MS);
	assert.deepEqual(attempts, [session]);
	assert.deepEqual(errors, []);
	assert.equal(recoveries.pending, false);
});
