import assert from "node:assert/strict";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type SelectionRow,
	type SessionId,
	sessionOf,
	until as untilValue,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { type ModelId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { type ControlAnswer, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { resume } from "../conversation.ts";
import { RemotePage } from "../remote-page.ts";
import { busySessions, failedSessions } from "../running.ts";
import { WorkerSignal } from "../work.ts";
import { dataDirectory, type Edits, powerStandIn, swap, temporary, until } from "./fixture.ts";
import { type Api, fakeProvider, type Refusal } from "./provider.ts";

/** 持有的请求数，每次变化时追加。 */
const counts = [0];
Object.assign(globalThis, { keepAwakeCounts: counts });
const held = () => counts.at(-1);

/** 启动装有本插件的临时 Pi Roam，供应商按 `answer` 回答。 */
async function startRoam(test: TestContext, answer: (api: Api) => Refusal | Promise<Refusal>, edits: Edits = {}) {
	const providers = await fakeProvider(test, answer);
	const dataDir = await dataDirectory(test, { "power.ts": () => powerStandIn, ...edits }, providers);
	// 测试实例默认只等 300 毫秒。CI 上新进程可能在接到第一条消息前就空闲退出。
	const t = await testServer({ dataDir, leaveOut: ["ssh"], idleMs: 3000 }, context);
	const by = await owner(t, context);
	const author = { kind: "person", person: by.person, name: by.name } as const;
	const asServer = <T>(call: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(call, context);
	/** 新建一个使用 `api` 的会话。 */
	const newSession = async (api: Api) => {
		const session = await asServer(async (ctx) => {
			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const models = await ctx.get(SessionModels, { workspace: pi, agents: "new" });
			const named = ({ rows }: { rows: readonly { name: string }[] }) => rows.some(({ name }) => name === api);
			const { rows } = await untilValue(models.listed, named, within(`供应商 ${api}`, ctx));
			const { provider } = rows.find(({ name }) => name === api)!;
			const model = { provider, model: "test" as ModelId, thinking: "off" as const };
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{ workspace: pi, name: api, input: { model }, by: { kind: "person", person: by.person } },
				ctx,
			);
			return sessionOf(workspace);
		});
		return {
			session,
			stop: () => asServer(async (ctx) => (await ctx.get(SessionControl, { session })).stop({}, ctx)),
			send: (text: string) =>
				asServer(async (ctx) => {
					const control = await ctx.get(SessionControl, { session });
					await control.send({ author, requestId: uuidv7(), text }, ctx);
				}),
			answer: (): Promise<ControlAnswer> =>
				asServer(async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 20 }, ctx)),
		};
	};
	return { t, by, newSession };
}

/** 会话停下并答过 “done”。 */
const done = ({ state, answers }: ControlAnswer) => state === "idle" && answers.some(({ text }) => text === "done");

it("区分有代理在工作的会话和主对话失败的会话", () => {
	const [working, failed, both, fresh] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
	const rows = [
		{ row: both, touchedAt: 3, summary: { run: "failed", busy: 1 } },
		{ row: working, touchedAt: 2, summary: { run: "busy", busy: 1 } },
		{ row: failed, touchedAt: 1, summary: { run: "failed", busy: 0 } },
		{ row: fresh, touchedAt: 0, summary: null },
	] as unknown as SelectionRow[];
	assert.deepEqual(busySessions(rows) as string[], [both, working]);
	assert.deepEqual([...failedSessions(rows)] as unknown[], [
		[both, 3],
		[failed, 1],
	]);
});

it("会话已经在运行时不发送", async () => {
	const session = "session" as SessionId;
	for (const state of ["working", "idle"]) {
		const sent: string[] = [];
		const control = {
			answer: async () => ({ state, answers: [] }),
			send: async ({ text }: { text: string }) => sent.push(text),
		};
		const ctx = { get: async () => control } as unknown as Ctx<PiRoamPrincipal>;
		await resume(session, { detail: "", at: 0 }, ctx);
		assert.equal(sent.length, state === "working" ? 0 : 1);
	}
});

it("会话工作时申请，答完后继续保持，服务关闭时放行", async (test) => {
	const { t, newSession } = await startRoam(test, () => sleep(3000, undefined));
	try {
		const { send, answer } = await newSession("claude");
		await sleep(2000);
		assert.equal(held(), 0, "空闲的会话不申请");
		await send("开始");
		await until("申请阻止睡眠", () => held() === 1);
		assert.equal((await answer()).state, "working");
		await until("会话答完", async () => done(await answer()));
		await sleep(2000);
		assert.equal(held(), 1, "答完后继续保持");
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
	assert.equal(held(), 0, "服务关闭时放行");
});

/** 在临时实例里挂起前几次模型请求，让测试决定如何中断它们。后续请求正常回答。 */
async function startRequest(test: TestContext, blocked = 1, edits: Edits = {}) {
	let calls = 0;
	const first = Promise.withResolvers<undefined>();
	const { t, newSession } = await startRoam(test, () => (++calls <= blocked ? first.promise : undefined), {
		"server.ts": swap("CHECK_MS = 15_000", "CHECK_MS = 300"),
		"keeper.ts": swap("LINGER_MS = 10 * 60_000", "LINGER_MS = 3000"),
		...edits,
	});
	const close = async () => {
		first.resolve(undefined);
		await t.close(context);
	};
	try {
		const chat = await newSession("claude");
		await chat.send("开始");
		await until(
			"会话登记任务并发出模型请求",
			() =>
				calls === 1 &&
				held() === 1 &&
				t.host.references(WorkerSignal).value.some(({ params }) => params.kind === "task"),
		);
		const crash = async () => {
			const worker = (await t.workers(context))[chat.session];
			assert.ok(worker?.status === "running");
			process.kill(worker.pid, "SIGKILL");
		};
		const shutdown = async () => {
			const runtime = await t.host.registry(ServerRuntime, context);
			const runner = await runtime.value.runner(context);
			assert.ok(runner);
			await runner.stop(chat.session);
		};
		return { ...chat, t, calls: () => calls, crash, shutdown, close };
	} catch (error) {
		await close();
		throw error;
	}
}

it("无人查看的会话在模型请求中崩溃时，自动恢复原任务，答完后放行", async (test) => {
	const { crash, calls, answer, close } = await startRequest(test);
	try {
		const start = counts.length;
		await crash();
		// 不能用 answer 轮询。读对话本身就会启动进程，掩盖插件没有恢复它的问题。
		await until("没有页面或其他调用时，模型请求再次发出", () => calls() >= 2);
		assert.deepEqual(counts.slice(start), [], "恢复期间没有放行");
		await until("会话答完", async () => done(await answer()));
		assert.deepEqual(
			(await answer()).answers.map(({ author }) => author?.kind),
			["person"],
		);
		await until("答完后放行", () => held() === 0);
		assert.equal(calls(), 2);
	} finally {
		await close();
	}
});

/** 让第二个进程响应 SessionStart 但不登记任务，在这段时间里模拟崩溃或主动关停。 */
async function beforeRegistration(test: TestContext) {
	const flag = join(await temporary(test), "delay");
	const delay = swap("held ??=", "if (delayed) return; held ??=");
	const request = await startRequest(test, 2, {
		"worker.ts": (text) =>
			`import { existsSync } from "node:fs";\nconst delayed = existsSync(${JSON.stringify(flag)});\n${delay(text)}`,
		"recovery.ts": swap("RETRY_MS = 15_000", "RETRY_MS = 4000"),
	});
	try {
		const start = counts.length;
		await writeFile(flag, "");
		await request.crash();
		await until("重新连接并请求模型", () => request.calls() === 2);
		const signals = request.t.host.references(WorkerSignal).value;
		assert.deepEqual(
			signals.map(({ params }) => params.kind),
			["worker"],
		);
		await rm(flag);
		return { ...request, start };
	} catch (error) {
		await request.close();
		throw error;
	}
}

it("进程已启动但还没登记任务就再次崩溃，仍会恢复", async (test) => {
	const { crash, calls, start, close } = await beforeRegistration(test);
	try {
		await crash();
		await until("再次恢复", () => calls() === 3);
		assert.deepEqual(counts.slice(start), [], "两次恢复之间没有放行");
		await until("答完后放行", () => held() === 0);
	} finally {
		await close();
	}
});

it("运行器在任务登记前主动关闭新进程，不再恢复", async (test) => {
	const { shutdown, calls, close } = await beforeRegistration(test);
	try {
		await shutdown();
		await until("主动关闭后放行", () => held() === 0);
		assert.equal(calls(), 2);
	} finally {
		await close();
	}
});

it("主动停止任务后不再请求模型，空闲进程按时退出", async (test) => {
	const { session, stop, calls, t, close } = await startRequest(test);
	try {
		assert.deepEqual(await stop(), { stopped: true });
		await until("会话进程正常退出", async () => !(await t.workers(context))[session]);
		await until("停止后放行", () => held() === 0);
		assert.equal(calls(), 1);
		assert.deepEqual(t.errors, []);
	} finally {
		await close();
	}
});

it("运行器主动关闭进程时不重启", async (test) => {
	const { session, calls, t, shutdown, close } = await startRequest(test);
	try {
		await shutdown();
		await until("关闭后放行", () => held() === 0);
		assert.equal(calls(), 1);
		assert.equal((await t.workers(context))[session], undefined);
	} finally {
		await close();
	}
});

it("运行中热更新插件，进程意外退出时仍能恢复", async (test) => {
	const { crash, calls, t, close } = await startRequest(test);
	try {
		const dir = join(t.userRoot, "pi-roam-keep-awake");
		await appendFile(join(dir, "worker.ts"), "globalThis.keepAwakeEdited = true;\n");
		await untilValue(t.plugins, ({ dirty }) => dirty.length > 0, within("发现插件有改动", context));
		await t.apply(context);
		await until("热更新后有任务标记", () =>
			t.host.references(WorkerSignal).value.some(({ params }) => params.kind === "task"),
		);
		assert.equal(calls(), 1);
		await crash();
		await until("会话恢复", () => calls() === 2);
	} finally {
		await close();
	}
});

it("重新加载插件时，新实例申请后旧实例才放行", async (test) => {
	const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
	const { t, newSession } = await startRoam(
		test,
		() => ({ error: { error: { code: "insufficient_quota", resets_at: resetsAt, type: "usage_limit_reached" } } }),
		{ "server.ts": swap("HANDOVER_MS = 30_000", "HANDOVER_MS = 5000") },
	);
	try {
		// 没有会话在运行，只有一个在等额度重置。新实例要先读到它的报错才会申请。
		const { send, answer } = await newSession("gpt");
		await send("开始");
		await until("申请阻止睡眠", () => held() === 1);
		await until("会话停下", async () => (await answer()).state === "idle");
		const start = counts.length - 1;
		// 只加注释时编译结果不变，插件不会重新加载。
		await appendFile(join(t.userRoot, "pi-roam-keep-awake", "server.ts"), "globalThis.keepAwakeEdited = true;\n");
		await untilValue(t.plugins, ({ dirty }) => dirty.length > 0, within("发现插件有改动", context));
		await t.apply(context);
		await until("旧实例放行", () => counts.length >= start + 3);
		assert.deepEqual(counts.slice(start), [1, 2, 1]);
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
	assert.equal(held(), 0, "服务关闭时放行");
});

it("额度用完后保持到重置，再让会话继续", async (test) => {
	const resets: Partial<Record<Api, number>> = {};
	/** 从第一次请求起，Claude 20 秒、GPT 8 秒后重置。Roam 会对 Claude 的这种报错重试约 14 秒才算失败。 */
	const answer = (api: Api): Refusal => {
		resets[api] ??= Math.ceil(Date.now() / 1000) + (api === "claude" ? 20 : 8);
		const reset = resets[api];
		if (Date.now() >= reset * 1000) return undefined;
		if (api === "gpt")
			return { error: { error: { code: "insufficient_quota", resets_at: reset, type: "usage_limit_reached" } } };
		const [, day, month, , clock] = new Date(reset * 1000).toUTCString().split(" ");
		const message = `usage limit reached: every account that serves "test" is held by magpie — Claude (a) is at 100% of its "5h" window, until ${month} ${Number(day)} ${clock} UTC+0. magpie uses it again once that window renews`;
		return { error: { type: "error", error: { type: "rate_limit_error", message } } };
	};
	const { t, newSession } = await startRoam(test, answer, {
		"keeper.ts": swap("LINGER_MS = 10 * 60_000", "LINGER_MS = 3000"),
		"quota.ts": swap("WAKE_DELAY_MS = 60_000", "WAKE_DELAY_MS = 1000"),
		"server.ts": swap("CHECK_MS = 15_000", "CHECK_MS = 300"),
	});
	try {
		const sessions = [await newSession("claude"), await newSession("gpt")];
		for (const { send } of sessions) await send("开始");
		await until("申请阻止睡眠", () => held() === 1);
		const answers = () => Promise.all(sessions.map((session) => session.answer()));
		await until(
			"两个会话都继续并答完",
			async () => {
				assert.equal(held(), 1, "等额度重置时继续保持");
				return (await answers()).every(done);
			},
			60,
		);
		const plugin = { kind: "plugin", plugin: "posvdm.keep-awake", name: "防睡眠" };
		for (const { answers: given } of await answers())
			assert.deepEqual(
				given.map(({ author }) => author),
				[plugin],
			);
		await until("全部停下后放行", () => held() === 0);
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});

it("有页面在其他设备上显示时申请，都离开 10 分钟后放行", async (test) => {
	const { t, by } = await startRoam(test, () => undefined, {
		"keeper.ts": swap("LINGER_MS = 10 * 60_000", "LINGER_MS = 3000"),
		"server.ts": swap("CHECK_MS = 15_000", "CHECK_MS = 300"),
	});
	try {
		const open = async () => (await t.client(by, context)).hold(RemotePage, {}, context);
		const [tablet, laptop] = [await open(), await open()];
		await until("申请阻止睡眠", () => held() === 1);
		tablet.release();
		await sleep(4000);
		assert.equal(held(), 1, "还有一个页面时继续保持");
		laptop.release();
		await sleep(1000);
		assert.equal(held(), 1, "都离开后继续保持");
		await until("到时间后放行", () => held() === 0);
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});

it("在不支持的系统上，页面也能登记", async (test) => {
	const { t, by } = await startRoam(test, () => undefined, { "power.ts": () => "export const acquirers = {};\n" });
	try {
		const client = await t.client(by, context);
		await client.get(RemotePage, {}, context, { readyTimeout: 5000 });
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});
