import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** 对插件源码的修改，按文件名列出。 */
export type Edits = Record<string, (text: string) => string>;

/** 把 `from` 换成 `to` 的修改。源码中没有 `from` 时报错。 */
export const swap = (from: string, to: string) => (text: string) => {
	assert.ok(text.includes(from), `源码中没有：${from}`);
	return text.replace(from, () => to);
};

/** 新建一个临时的 Pi Roam 数据目录，手动安装本插件并配置供应商。`edits` 修改安装的源码。 */
export async function dataDirectory(t: TestContext, edits: Edits, providers: object) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-keep-awake-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const plugin = join(dir, "plugins", "pi-roam-keep-awake");
	await mkdir(plugin, { recursive: true });
	for (const file of await readdir(root)) {
		if (!file.endsWith(".ts") && !["package.json", "plugin.json"].includes(file)) continue;
		const text = await readFile(join(root, file), "utf8");
		await writeFile(join(plugin, file), edits[file]?.(text) ?? text);
	}
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers }));
	return dir;
}

/** 等到 `done` 成立，最多 `seconds` 秒。 */
export async function until(what: string, done: () => boolean | Promise<boolean>, seconds = 30) {
	const end = Date.now() + seconds * 1000;
	while (!(await done())) {
		assert.ok(Date.now() < end, `等待超时：${what}`);
		await sleep(200);
	}
}
