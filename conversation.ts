import { type Ctx, idOf, type PiRoamPrincipal, type SessionId, ThingsList, until } from "@earendil-works/pi-roam/v1";
import { AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { keepAwakePlugin } from "./plugin.ts";
import type { Failure } from "./quota.ts";

/** 会话的主对话这次失败的报错。主对话没有失败，或失败没有附带文字时没有。 */
export async function mainFailure(session: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<Failure | undefined> {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "here" });
	const [row] = (await until(things.list, ({ rows }) => rows.length > 0, ctx)).rows;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
	const main = await until(agent.main, (key) => key !== null, ctx);
	const { rows } = await until(agent.conversations, (list) => list !== undefined, ctx);
	const conversation = rows.find((row) => row.conversation === main);
	if (conversation?.run.kind !== "failed" || conversation.run.detail === undefined) return undefined;
	return { detail: conversation.run.detail, at: conversation.lastActivityAt };
}

/** 告诉主对话额度已重置，让它继续。已经在运行时不发送，同一次失败重复发送时只算一次。 */
export async function resume(session: SessionId, failure: Failure, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const control = await ctx.get(SessionControl, { session });
	// 失败的状态由会话进程异步上报，用户可能刚让会话继续。
	if ((await control.answer({}, ctx)).state === "working") return;
	await control.send(
		{
			text: "之前额度用完了，现在已重置，继续",
			author: { kind: "plugin", plugin: keepAwakePlugin.name, name: "防睡眠" },
			requestId: `quota-${failure.at}`,
			whenBusy: "steer",
		},
		ctx,
	);
}
