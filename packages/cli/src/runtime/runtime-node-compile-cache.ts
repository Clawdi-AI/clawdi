import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getCliVersion } from "../lib/version";
import { log, toErrorMessage } from "../serve/log";
import type { RuntimePaths } from "./paths";
import { runningAsRoot } from "./runtime-user-command";
import { writeRuntimePlatformFileAtomic } from "./state";

const CACHE_DIRECTORY = "node-compile-cache";

export function runtimeNodeCompileCachePath(paths: RuntimePaths): string {
	return join(paths.cacheRoot, CACHE_DIRECTORY);
}

export function removeLegacyRuntimeNodeCompileCache(tmpRoot = "/tmp"): void {
	if (!runningAsRoot()) return;
	try {
		const path = join(tmpRoot, CACHE_DIRECTORY);
		const cache = lstatSync(path, { throwIfNoEntry: false });
		if (!cache?.isDirectory() || cache.uid !== 0) return;

		// A root-owned, sticky /tmp prevents tenants from swapping the entry
		// between lstat and rm. Only recurse into a cache tenants cannot write.
		const parent = lstatSync(tmpRoot);
		if (
			!parent.isDirectory() ||
			parent.uid !== 0 ||
			((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) ||
			(cache.mode & 0o022) !== 0
		) {
			throw new Error("legacy compile cache or its parent is not protected from replacement");
		}
		rmSync(path, { force: true, recursive: true });
	} catch (error) {
		log.warn("runtime.cli_legacy_compile_cache_cleanup_failed", { error: toErrorMessage(error) });
	}
}

// Run after activation so retiring services can flush their entries before eviction.
export function evictPreviousRuntimeNodeCompileCache(paths: RuntimePaths): void {
	if (!runningAsRoot()) return;
	const markerPath = join(paths.cacheRoot, `${CACHE_DIRECTORY}.version`);
	const version = `${getCliVersion()}\n`;
	try {
		if (
			lstatSync(markerPath, { throwIfNoEntry: false })?.isFile() &&
			readFileSync(markerPath, "utf8") === version
		) {
			return;
		}
		rmSync(runtimeNodeCompileCachePath(paths), { force: true, recursive: true });
		writeRuntimePlatformFileAtomic(paths, markerPath, version, { mode: 0o600 });
	} catch (error) {
		log.warn("runtime.cli_compile_cache_eviction_failed", { error: toErrorMessage(error) });
	}
}
