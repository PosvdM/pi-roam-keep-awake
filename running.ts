import { attention, type SelectionRow, type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { keepAwakePlugin } from "./plugin.ts";

/**
 * 有代理在工作的会话，以及主对话失败的会话。主对话失败后会话的状态是 failed，子代理可能仍在工作。
 * 工作中的对话多的排在前面，其次是最近有消息的，因此只需要看列表的第一页。
 */
export const ActiveSessions = keepAwakePlugin.selection("active-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	where: attention("working", "failed"),
	sort: [
		{ by: "summary", field: "busy", dir: "desc" },
		{ by: "touchedAt", dir: "desc" },
	],
});

const summaryOf = (row: SelectionRow) => row.summary as SessionSummary | null;
const idOfRow = (row: SelectionRow) => sessionOf(row.row as WorkspaceId);

/** `rows` 中有代理在工作的会话。 */
export function busySessions(rows: readonly SelectionRow[]): SessionId[] {
	return rows.filter((row) => (summaryOf(row)?.busy ?? 0) > 0).map(idOfRow);
}

/** `rows` 中主对话失败的会话，值为最后一条消息的时间。 */
export function failedSessions(rows: readonly SelectionRow[]): Map<SessionId, number> {
	return new Map(rows.filter((row) => summaryOf(row)?.run === "failed").map((row) => [idOfRow(row), row.touchedAt]));
}
