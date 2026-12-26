import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context, type SelectionRow, sessionOf, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { busySessions } from "../running.ts";
import { fixture, until } from "./fixture.ts";

// 代替 power.ts：只记录持有的请求数，不影响运行测试的电脑，在不支持的系统上也能运行。
const powerStandIn = `
export const acquirers = {
	[process.platform]: () => {
		globalThis.keepAwakeHeld = (globalThis.keepAwakeHeld ?? 0) + 1;
		return () => { globalThis.keepAwakeHeld--; };
	},
};
`;
const held = () => (globalThis as { keepAwakeHeld?: number }).keepAwakeHeld ?? 0;

it("主对话失败但子代理仍在工作的会话也算在工作", () => {
	const [failed, stopped, fresh] = [uuidv7(), uuidv7(), uuidv7()];
	const rows = [
		{ row: failed, attention: "failed", summary: { run: "failed", busy: 1 } },
		{ row: stopped, attention: "failed", summary: { run: "failed", busy: 0 } },
		{ row: fresh, attention: "none", summary: null },
	];
	assert.deepEqual(busySessions(rows as unknown as SelectionRow[]), [failed]);
});

it("会话工作时申请，答完后继续保持，服务关闭时放行", async (test) => {
	const plugin = await fixture(test);
	await writeFile(join(plugin, "power.ts"), powerStandIn);
	const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
	try {
		const by = await owner(t, context);
		const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		// 沙箱里的时钟在脚本运行期间不走，只能用循环次数让工具运行几秒。
		const code = "for (let i = 0; i < 3e7; i++); return 'ok';";
		const provider = await testModelProvider(
			t,
			{ workspace: pi, by, script: [callAnswer("codemode", { code }), "done"] },
			context,
		);
		const session = await t.host.root(async (ctx) => {
			const made = await makeWorkspace(
				await ctx.get(Things, {}),
				SessionWorkspace,
				{
					workspace: pi,
					name: "防睡眠测试",
					input: { model: { provider, model: "faux-1" as ModelId, thinking: "off" } },
					by: { kind: "person", person: by.person },
				},
				ctx,
			);
			return sessionOf(made.workspace);
		}, context);
		await sleep(2000);
		assert.equal(held(), 0, "空闲的会话不申请");

		await t.host.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session })).send(
					{ author: { kind: "person", person: by.person, name: by.name }, requestId: uuidv7(), text: "开始" },
					ctx,
				),
			context,
		);
		await until("申请阻止睡眠", () => held() === 1);
		await until("会话答完", async () => {
			const answer = await t.host.root(
				async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 5 }, ctx),
				context,
			);
			return answer.state === "idle" && JSON.stringify(answer.answers).includes("done");
		});
		await sleep(2000);
		assert.equal(held(), 1, "答完后继续保持");
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
	assert.equal(held(), 0, "服务关闭时放行");
});
