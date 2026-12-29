import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, openPage, owner, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { RemotePage } from "../remote-page.ts";
import { copyPlugin, type Edits, swap, temporary, until } from "./fixture.ts";

/** 记下页面建立的连接，供测试断开。 */
const recordSockets = `
	window.sockets = [];
	window.WebSocket = class extends WebSocket {
		constructor(...args) {
			super(...args);
			window.sockets.push(this);
		}
	};
`;

/** 在真实页面中运行 `work`，结束时确认浏览器和服务端都没有报错。`counts` 依次记录登记的页面数。 */
async function openRoam(
	test: TestContext,
	edits: Edits,
	work: (page: {
		readonly counts: readonly number[];
		readonly run: (script: string) => Promise<unknown>;
		readonly show: (state: "visible" | "hidden") => Promise<unknown>;
	}) => Promise<void>,
) {
	const plugin = await temporary(test);
	await copyPlugin(plugin, { "power.ts": () => "export const acquirers = {};\n", ...edits });
	const page = await openPage({ plugins: [plugin], leaveOut: ["ssh"], viewport: PHONE, as: owner }, context);
	const { browser, server } = page;
	try {
		const counts: number[] = [];
		const watch = await server.host.references(RemotePage).watch(context);
		counts.push(watch.value.length);
		watch.start(async (call) => void (call.kind === "value" && counts.push(call.value.length)));
		await browser.call("Page.addScriptToEvaluateOnNewDocument", { source: recordSockets });
		await page.open("/");
		await browser.wait("document.querySelector('main, [role=main]')?.getClientRects().length");
		const run = (script: string) => browser.evaluate(script);
		await work({
			counts,
			run,
			show: (state) =>
				run(`Object.defineProperty(document, "visibilityState", { configurable: true, value: "${state}" });
					document.dispatchEvent(new Event("visibilitychange"));`),
		});
		assert.deepEqual(await browser.leave(), []);
		assert.deepEqual(browser.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await page.close(context);
	}
}

it("页面在其他设备上显示时登记，切到后台时撤销，断线重连后恢复", { skip: BROWSER_SKIP }, (test) => {
	// 测试只能从本机地址打开页面，所以去掉对地址的判断。
	const remote = { "web.ts": swap("!isLoopback(new URL(location.href))", "true") };
	return openRoam(test, remote, async ({ counts, run, show }) => {
		await until("登记", () => counts.at(-1) === 1);
		await show("hidden");
		await until("撤销", () => counts.at(-1) === 0);
		await show("visible");
		await until("再次登记", () => counts.at(-1) === 1);
		const before = counts.length;
		await run("window.sockets.at(-1).close()");
		await until("重连后恢复", () => counts.length >= before + 2);
		assert.deepEqual(counts.slice(before), [0, 1]);
	});
});

it("页面在本机打开时不登记", { skip: BROWSER_SKIP }, (test) =>
	openRoam(test, {}, async ({ counts, show }) => {
		await sleep(2000);
		await show("hidden");
		await show("visible");
		await sleep(1000);
		assert.deepEqual(counts, [0]);
	}),
);
