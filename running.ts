import { attention, type SelectionRow, type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { keepAwakePlugin } from "./plugin.ts";

/**
 * 可能有代理在工作的会话。主对话失败后会话的状态是 failed，子代理可能仍在工作，所以两种状态都选。
 * 工作中的对话多的排在前面，因此只需要看列表的第一页。
 */
export const BusySessions = keepAwakePlugin.selection("busy-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	where: attention("working", "failed"),
	sort: [{ by: "summary", field: "busy", dir: "desc" }],
});

/** `rows` 中有代理在工作的会话。 */
export function busySessions(rows: readonly SelectionRow[]): SessionId[] {
	return rows
		.filter(({ summary }) => ((summary as SessionSummary | null)?.busy ?? 0) > 0)
		.map(({ row }) => sessionOf(row as WorkspaceId));
}
