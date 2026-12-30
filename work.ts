import { obj, oneOf, Server } from "@earendil-works/pi-roam/v1";
import { keepAwakePlugin } from "./plugin.ts";

/** 分别登记进程和正在执行的任务。会话身份由连接提供，不接受调用方指定。 */
export const WorkerSignal = keepAwakePlugin.remote(
	"worker-signal",
	{
		version: 1,
		params: { kind: oneOf("worker", "task") },
		hostAddress: () => Server(),
		admission: obj({}),
	},
	{ linger: false },
);
