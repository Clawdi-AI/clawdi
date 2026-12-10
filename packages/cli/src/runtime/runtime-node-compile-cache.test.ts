import { afterEach, expect, test } from "bun:test";
import {
	chmodSync,
	chownSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCliVersion } from "../lib/version";
import { getRuntimePaths } from "./paths";
import {
	evictPreviousRuntimeNodeCompileCache,
	removeLegacyRuntimeNodeCompileCache,
	runtimeNodeCompileCachePath,
} from "./runtime-node-compile-cache";
import { runningAsRoot } from "./runtime-user-command";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture(): string {
	const root = mkdtempSync(join(tmpdir(), "clawdi-node-compile-cache-"));
	roots.push(root);
	return root;
}

test.skipIf(!runningAsRoot())("removes a root legacy cache on each reconciliation", () => {
	const root = fixture();
	chmodSync(root, 0o1777);
	const cache = join(root, "node-compile-cache");
	const sibling = join(root, "unrelated");
	writeFileSync(sibling, "keep");
	for (let attempt = 0; attempt < 2; attempt += 1) {
		mkdirSync(cache, { mode: 0o700 });
		writeFileSync(join(cache, "entry"), "cache");
		removeLegacyRuntimeNodeCompileCache(root);
		expect(existsSync(cache)).toBe(false);
		removeLegacyRuntimeNodeCompileCache(root);
	}
	expect(readFileSync(sibling, "utf8")).toBe("keep");
});

test.skipIf(!runningAsRoot())("leaves tenant-owned caches and symlinks alone", () => {
	const root = fixture();
	const cache = join(root, "node-compile-cache");
	const target = join(root, "target");
	mkdirSync(target);
	symlinkSync(target, cache);
	removeLegacyRuntimeNodeCompileCache(root);
	expect(readlinkSync(cache)).toBe(target);
	expect(existsSync(target)).toBe(true);

	rmSync(cache);
	mkdirSync(cache, { mode: 0o700 });
	chownSync(cache, 10_001, 10_001);
	writeFileSync(join(cache, "entry"), "tenant data");
	removeLegacyRuntimeNodeCompileCache(root);
	expect(readFileSync(join(cache, "entry"), "utf8")).toBe("tenant data");
});

test.skipIf(!runningAsRoot())("evicts old managed cache entries and retains current ones", () => {
	const cacheRoot = fixture();
	const paths = { ...getRuntimePaths({ mode: "hosted" }), cacheRoot };
	const cache = runtimeNodeCompileCachePath(paths);
	const marker = join(cacheRoot, "node-compile-cache.version");
	writeFileSync(marker, "previous-version\n");
	mkdirSync(cache);
	writeFileSync(join(cache, "old"), "old bytecode");

	evictPreviousRuntimeNodeCompileCache(paths);
	expect(existsSync(cache)).toBe(false);
	expect(readFileSync(marker, "utf8")).toBe(`${getCliVersion()}\n`);

	mkdirSync(cache);
	writeFileSync(join(cache, "current"), "current bytecode");
	evictPreviousRuntimeNodeCompileCache(paths);
	expect(readFileSync(join(cache, "current"), "utf8")).toBe("current bytecode");
});
