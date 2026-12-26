import assert from "node:assert/strict";
import { it } from "node:test";
import { Keeper, LINGER_MS, RETRY_MS } from "../keeper.ts";

/** 由测试推进时间的 Keeper，`log` 依次记录申请、放行和报错。 */
function setUp() {
	const log: string[] = [];
	let now = 0;
	let lost: (error: Error) => void = () => {};
	const keeper = new Keeper(
		(onLost) => {
			log.push("申请");
			lost = onLost;
			return () => log.push("放行");
		},
		(error) => log.push(error.message),
		() => now,
	);
	/** 过 `ms` 毫秒后更新一次。 */
	const after = (ms: number, running: boolean) => {
		now += ms;
		keeper.update(running);
	};
	return { log, keeper, after, lose: () => lost(new Error("失效")) };
}

it("没有代理在工作时不申请", () => {
	const { log, after } = setUp();
	after(0, false);
	after(LINGER_MS * 2, false);
	assert.deepEqual(log, []);
});

it("全部停下 10 分钟后放行，期间恢复工作则重新计时", () => {
	const { log, after } = setUp();
	after(0, true);
	after(LINGER_MS * 5, true);
	after(LINGER_MS - 1, false);
	after(0, true);
	after(LINGER_MS - 1, false);
	assert.deepEqual(log, ["申请"]);
	after(1, false);
	assert.deepEqual(log, ["申请", "放行"]);
	after(LINGER_MS, true);
	assert.deepEqual(log, ["申请", "放行", "申请"]);
});

it("请求失效后报错，隔 1 分钟重新申请", () => {
	const { log, after, lose } = setUp();
	after(0, true);
	lose();
	after(RETRY_MS - 1, true);
	assert.deepEqual(log, ["申请", "失效"]);
	after(1, true);
	assert.deepEqual(log, ["申请", "失效", "申请"]);
});

it("插件停用时立即放行，只放行一次", () => {
	const { log, keeper, after } = setUp();
	after(0, true);
	keeper.release();
	keeper.release();
	assert.deepEqual(log, ["申请", "放行"]);
});
