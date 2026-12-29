import { obj, Server } from "@earendil-works/pi-roam/v1";
import { keepAwakePlugin } from "./plugin.ts";

/**
 * 在其他设备上显示着的页面持有它，切到后台、关闭或断开连接时失去。服务端只看有没有页面持有，所以没有内容。
 * `linger: false` 让页面切到后台后立即放手，而不是再保留 30 秒。
 */
export const RemotePage = keepAwakePlugin.remote(
	"remote-page",
	{ version: 1, params: {}, hostAddress: () => Server(), admission: obj({}) },
	{ linger: false },
);
