// 在本机模拟模型供应商，提供 Claude 和 OpenAI Responses 两种接口。

import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";

/** 供应商的接口，也是它在 models.json 中的名字。不能叫 openai，否则会被当成内置供应商。 */
export type Api = "claude" | "gpt";

/** 供应商拒绝请求时的回答：`error` 是 429 的正文。没有时正常回答 “done”。 */
export type Refusal = { readonly error: unknown } | undefined;

const message = { id: "msg_1", type: "message", role: "assistant" };
const text = { type: "output_text", text: "done", annotations: [] };

/** 两种接口回答 “done” 的事件流。 */
const DONE: Record<Api, readonly { readonly type: string; readonly [field: string]: unknown }[]> = {
	claude: [
		{
			type: "message_start",
			message: { ...message, model: "claude", content: [], usage: { input_tokens: 1, output_tokens: 1 } },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	],
	gpt: [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			item_id: "msg_1",
			part: { ...text, text: "" },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "done" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...message, status: "completed", content: [text] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				output: [{ ...message, status: "completed", content: [text] }],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	],
};

/** 启动假供应商，每次请求按 `answer` 回答。返回 models.json 中的供应商配置。 */
export async function fakeProvider(t: TestContext, answer: (api: Api) => Refusal | Promise<Refusal>) {
	const server = createServer(async (request, response) => {
		await request.resume().toArray();
		const api = request.url?.startsWith("/gpt") ? "gpt" : "claude";
		const refusal = await answer(api);
		if (refusal) {
			response.writeHead(429, { "content-type": "application/json", "x-should-retry": "false" });
			response.end(JSON.stringify(refusal.error));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of DONE[api]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		response.end();
	});
	// 系统分配的端口可能是 fetch 拒绝访问的端口，这些端口都在 10080 以下。
	let port = 0;
	for (let listening = false; !listening; ) {
		port = 20_000 + Math.floor(Math.random() * 40_000);
		server.listen(port, "127.0.0.1");
		listening = await once(server, "listening").then(
			() => true,
			() => false,
		);
	}
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const url = `http://127.0.0.1:${port}`;
	const models = [{ id: "test", contextWindow: 100_000, maxTokens: 9000 }];
	return {
		claude: { api: "anthropic-messages", baseUrl: `${url}/claude`, apiKey: "test", models },
		gpt: { api: "openai-responses", baseUrl: `${url}/gpt`, apiKey: "test", models },
	};
}
