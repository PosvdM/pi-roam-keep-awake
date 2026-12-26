import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Roam 不允许插件目录嵌套。只复制包内文件，避免把 node_modules 中的内置插件当成子目录。
export async function fixture(t: TestContext) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-keep-awake-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	for (const file of await readdir(root)) {
		if (file.endsWith(".ts") || ["README.md", "package.json", "plugin.json"].includes(file))
			await copyFile(join(root, file), join(dir, file));
	}
	return dir;
}

/** 等到 `done` 成立，最多 30 秒。 */
export async function until(what: string, done: () => boolean | Promise<boolean>) {
	const end = Date.now() + 30_000;
	while (!(await done())) {
		assert.ok(Date.now() < end, `等待超时：${what}`);
		await sleep(200);
	}
}
