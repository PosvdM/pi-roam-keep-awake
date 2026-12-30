import { obj, Server } from "@earendil-works/pi-roam/v1";
import { keepAwakePlugin } from "./plugin.ts";

/** 会话进程有可执行的任务或定时重试时持有。会话身份由连接提供，不接受调用方指定。 */
export const RunningTask = keepAwakePlugin.remote(
	"running-task",
	{ version: 1, params: {}, hostAddress: () => Server(), admission: obj({}) },
	{ linger: false },
);
