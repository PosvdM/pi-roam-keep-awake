import assert from "node:assert/strict";
import { it } from "node:test";
import { MAX_WAIT_MS, WAKE_DELAY_MS, wakeTime } from "../quota.ts";

const HOUR = 3_600_000;

/** 失败于 `at`、报错为 `detail` 时，插件认为额度何时重置。 */
function resetOf(detail: string, at: string): string | undefined {
	const wakeAt = wakeTime({ detail, at: Date.parse(at) });
	return wakeAt === undefined ? undefined : new Date(wakeAt - WAKE_DELAY_MS).toISOString();
}

const magpie = (until: string) =>
	`usage limit reached: every account that serves "claude/opus" is held by magpie — ${until}. magpie uses it again once that window renews`;

it("读取 OpenAI 兼容接口的报错", () => {
	const detail = String.raw`pi-endpoints API error (429): {"code":"insufficient_quota","message":"usage limit reached: every account that serves \"codex/gpt\" has used up its allowance and is set in magpie not to spend its credits — ChatGPT (someone@example.com · Team) has used up a usage window and is set not to spend its credits, until 09:05 UTC+0. magpie uses it again once that window renews","param":null,"resets_at":1798275904,"resets_in_seconds":5552,"type":"usage_limit_reached"}`;
	assert.equal(resetOf(detail, "2026-12-26T07:32:32Z"), "2026-12-26T09:05:04.000Z");
	const relative = '429: {"type":"usage_limit_reached","resets_in_seconds":7200}';
	assert.equal(resetOf(relative, "2026-12-26T07:00:00Z"), "2026-12-26T09:00:00.000Z");
});

it("读取 Magpie 写在文字中的时间", () => {
	const at = "2026-12-26T15:30:00Z";
	assert.equal(resetOf(magpie("Claude (a) is at 100%, until 17:05 UTC+0"), at), "2026-12-26T17:05:00.000Z");
	const held = "You've hit your session limit (out of its allowance: not asked again before 17:05 UTC+0)";
	assert.equal(resetOf(held, at), "2026-12-26T17:05:00.000Z");
	assert.equal(resetOf("(model not served: not asked again before 17:05 UTC+0)", at), undefined);
	// 报错所在时区已经是第二天。
	assert.equal(
		resetOf(magpie("Claude (a) is at 100%, until 01:05 UTC+8"), "2026-12-26T16:30:00Z"),
		"2026-12-26T17:05:00.000Z",
	);
	assert.equal(resetOf(magpie("Claude (a) is at 100%, until Dec 27 01:05 UTC+8"), at), "2026-12-26T17:05:00.000Z");
	assert.equal(resetOf(magpie("Claude (a) is at 100%, until 21:07:30 UTC+5:30"), at), "2026-12-26T15:37:30.000Z");
	assert.equal(resetOf(magpie("Claude (a) is at 100%, until 11:05 UTC-5"), at), "2026-12-26T16:05:00.000Z");
	assert.equal(
		resetOf(magpie("Claude (a) is at 100%, until Jan 1 02:00 UTC+8"), "2026-12-31T15:00:00Z"),
		"2026-12-31T18:00:00.000Z",
	);
});

it("请求期间跨过零点或新年时，时间算到第二天或第二年", () => {
	assert.equal(
		resetOf(magpie("A (a) is at 100%, until 02:00 UTC+0"), "2026-12-26T23:59:50Z"),
		"2026-12-27T02:00:00.000Z",
	);
	assert.equal(
		resetOf(magpie("A (a) is at 100%, until Jan 1 02:00 UTC+0"), "2026-12-31T23:59:50Z"),
		"2027-01-01T02:00:00.000Z",
	);
});

it("字段和文字中的时间不同时取晚的", () => {
	const at = "2026-12-26T07:00:00Z";
	const seconds = Date.parse(at) / 1000 + 900;
	const detail = `429: {"message":"${magpie("A (a) is at 100%, until 11:00 UTC+0")}","resets_at":${seconds},"resets_in_seconds":900}`;
	assert.equal(resetOf(detail, at), "2026-12-26T11:00:00.000Z");
});

it("多个账号时按最早恢复的算", () => {
	const detail = magpie("A (a) is at 100%, until Dec 29 03:00 UTC+0; B (b) is at 100%, until 17:05 UTC+0");
	assert.equal(resetOf(detail, "2026-12-26T15:30:00Z"), "2026-12-26T17:05:00.000Z");
});

it("读取 Roam 中登录的 ChatGPT 的报错", () => {
	const detail = "You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.";
	assert.equal(resetOf(detail, "2026-12-26T07:00:00Z"), "2026-12-26T07:42:00.000Z");
});

it("没写重置时间，或要等 6 小时以上时不等", () => {
	const at = Date.parse("2026-12-26T07:00:00Z");
	assert.equal(wakeTime({ detail: "fetch failed: connect ECONNREFUSED", at }), undefined);
	assert.equal(wakeTime({ detail: "429: rate limit exceeded, try again later", at }), undefined);
	const after = (ms: number) => wakeTime({ detail: `{"resets_at":${(at + ms) / 1000}}`, at });
	assert.equal(after(MAX_WAIT_MS), at + MAX_WAIT_MS + WAKE_DELAY_MS);
	assert.equal(after(MAX_WAIT_MS + 1000), undefined);
	assert.equal(after(72 * HOUR), undefined);
});

it("报错里的重置时间已经过了时，从失败时算起", () => {
	const at = Date.parse("2026-12-26T09:06:10Z");
	assert.equal(wakeTime({ detail: '{"resets_at":1798275904}', at }), at + WAKE_DELAY_MS);
});
