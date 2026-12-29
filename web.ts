import { defineFacet, isLoopback } from "@earendil-works/pi-roam/v1";
import { pageHold, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useSyncExternalStore } from "react";
import { RemotePage } from "./remote-page.ts";

function subscribe(changed: () => void) {
	document.addEventListener("visibilitychange", changed);
	return () => document.removeEventListener("visibilitychange", changed);
}

/** 页面显示期间持有 `RemotePage`。断线时引用仍在，重新连上后服务端立即知道，不用等页面再登记一次。 */
function RemotePageHold() {
	const visible = useSyncExternalStore(subscribe, () => document.visibilityState === "visible");
	useHeld(RemotePage, visible ? {} : undefined, []);
	return null;
}

export default defineFacet((_host, self) => {
	// 本机的窗口可能一直开着，算进来电脑就不会睡眠。有人在本机操作时，系统本来就不会睡眠。
	if (!isLoopback(new URL(location.href))) pageHold(self, RemotePageHold);
});
