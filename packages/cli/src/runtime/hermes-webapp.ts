import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateFileAtomic } from "../lib/private-file";
import { ensureDirectoryWithinTrustedRoot, openTrustedDirectory } from "../lib/trusted-directory";
import { log } from "../serve/log";
import { readRuntimeAppliedState } from "./applied-state";
import { hermesUiUnit } from "./component-observation";
import { hermesManagedPython } from "./hermes-python";
import type { RuntimePaths } from "./paths";
import { downloadRuntimeAsset, RuntimeAssetDownloadError, sha256File } from "./runtime-asset";
import { spawnRuntimeUserCommand } from "./runtime-user-command";
import { writeRuntimePlatformFileAtomic } from "./state";

class RendererError extends Error {}

export function hermesWebappDiagnostic(paths: RuntimePaths): string | null {
	const file = join(paths.statusRoot, "hermes-webapp.reason");
	try {
		return readFileSync(file, "utf8").trim();
	} catch {
		return null;
	}
}

function report(paths: RuntimePaths, reason: string | null) {
	if (hermesWebappDiagnostic(paths) === reason) return;
	const file = join(paths.statusRoot, "hermes-webapp.reason");
	try {
		if (reason) writeRuntimePlatformFileAtomic(paths, file, `${reason}\n`);
		else rmSync(file, { force: true });
	} catch {
		log.warn("runtime.hermes_webapp_diagnostic_write_failed", { reason });
		return;
	}
	if (reason) log.warn("runtime.hermes_webapp_unavailable", { reason });
}

function pruneVersions(root: string, current: string, previous: string | null) {
	try {
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || !/^v\d+\.\d+\.\d+-(amd64|arm64)$/.test(entry.name)) continue;
			if (entry.name !== current && entry.name !== previous)
				rmSync(join(root, entry.name), { recursive: true, force: true });
		}
	} catch {
		log.warn("runtime.hermes_webapp_prune_failed", { current });
	}
}

// The service state root is private. Hermes must be able to traverse the renderer store.
function store(paths: RuntimePaths) {
	return join(dirname(dirname(paths.configurationRoot)), "opt/clawdi/hermes-webapp");
}

export function hermesWebappIssue(paths: RuntimePaths) {
	if (!existsSync(join(paths.userHome, ".hermes/hermes-agent/gateway/webapp_listener.py")))
		return "code_missing";
	return existsSync(join(store(paths), "current/index.html")) ? null : "bundle_missing";
}

// Hermes apps/docs/content/en/user-guide/features/web-dashboard.md:1125 documents light mode (1 thread, 1 GiB heap).
export const HERMES_BUILD_DEFAULTS = { HERMES_WEB_BUILD_LIGHT: "1", MIMALLOC_ALLOW_THP: "0" };

export function configureHermesSystemEnv(paths: RuntimePaths, current?: string) {
	const etc = dirname(paths.configurationRoot);
	const directory = join(etc, "hermes");
	ensureDirectoryWithinTrustedRoot(etc, directory, { mode: 0o755 });
	closeSync(openTrustedDirectory(directory));
	const path = join(directory, ".env");
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o022))
		throw new Error("Untrusted Hermes system environment");
	const before = stat ? readFileSync(path, "utf8") : "";
	let after = before;
	const settings = { ...HERMES_BUILD_DEFAULTS, HERMES_WEBAPP_DIST: current };
	for (const [name, value] of Object.entries(settings)) {
		if (value === undefined) continue;
		const key = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, "gm");
		const line = `${name}=${value}`;
		if (!key.test(after)) {
			if (after && !after.endsWith("\n")) after += "\n";
			after += `${line}\n`;
		} else if (name === "HERMES_WEBAPP_DIST") {
			after = after.replace(key, () => line);
		}
	}
	if (before !== after)
		writePrivateFileAtomic(path, after, { mode: stat ? stat.mode & 0o777 : 0o644 });
}

function fetchRenderer(tag: string, arch: string, staging: string, dist: string) {
	const base = `https://github.com/Clawdi-AI/clawdi/releases/download/hermes-webapp-${tag}`;
	const asset = `hermes-webapp-linux-${arch}.tar.gz`;
	const sums = join(staging, "SHA256SUMS");
	const archive = join(staging, asset);
	downloadRuntimeAsset(`${base}/SHA256SUMS`, sums, staging, "Hermes Webapp", 15_000);
	const hash = readFileSync(sums, "utf8")
		.split("\n")
		.find((line) => line.slice(64) === `  ${asset}`)
		?.slice(0, 64);
	if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new RendererError("checksum_missing");
	downloadRuntimeAsset(`${base}/${asset}`, archive, staging, "Hermes Webapp", 60_000);
	if (sha256File(archive) !== hash) throw new RendererError("checksum_mismatch");
	// Inspect original modes before extraction can mask special bits or create devices.
	const entries = spawnSync(
		"tar",
		["--numeric-owner", "--quoting-style=escape", "-tvzf", archive],
		{
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	if (
		entries.status !== 0 ||
		!entries.stdout
			.trimEnd()
			.split("\n")
			.every((line) => /^[-d]([r-][w-][x-]){3} /.test(line))
	)
		throw new RendererError("unsafe_archive");
	mkdirSync(dist);
	const tar = spawnSync(
		"tar",
		["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", dist],
		{ timeout: 30_000 },
	);
	if (tar.status !== 0) throw new RendererError("extraction_failed");
}

function validateRendererTree(path: string): void {
	const stat = lstatSync(path);
	if (stat.mode & 0o7000 || !(stat.isFile() || stat.isDirectory()))
		throw new RendererError("unsafe_archive");
	if (stat.isDirectory()) {
		for (const name of readdirSync(path)) validateRendererTree(join(path, name));
	}
}

// Upstream runs freshness.mjs with its managed Node, whose exact version is in the receipt.
const CHECK = `
import sys
from pathlib import Path
from hermes_cli.source_build import source_product_current
sys.exit(0 if source_product_current(Path.cwd(), "webapp", Path(sys.argv[1])) else 1)
`;

export function prepareHermesWebapp(
	paths: RuntimePaths,
	identity: { uid: number; gid: number },
): boolean {
	const issue = hermesWebappIssue(paths);
	if (issue === "code_missing") {
		report(paths, issue);
		return false;
	}
	const home = paths.userHome;
	const source = join(home, ".hermes/hermes-agent");
	const root = store(paths);
	const current = join(root, "current");
	const options = { runtimeUid: identity.uid, runtimeGid: identity.gid, timeoutMs: 15_000 };
	// An old bundle can keep an active Webapp serving, but must never trigger a switch.
	const keepServing = () =>
		!issue && hermesUiUnit(readRuntimeAppliedState(paths)) === "hermes-gateway.service";
	try {
		const tags = spawnRuntimeUserCommand(
			"git",
			["tag", "--points-at", "HEAD"],
			home,
			source,
			options,
		);
		const tag =
			tags.status === 0 &&
			String(tags.stdout)
				.split("\n")
				.find((value) => /^v\d+\.\d+\.\d+$/.test(value));
		if (!tag) throw new RendererError("untagged_checkout");
		if (process.arch !== "x64" && process.arch !== "arm64")
			throw new RendererError("unsupported_arch");
		const arch = process.arch === "x64" ? "amd64" : "arm64";
		const version = `${tag}-${arch}`;
		const previous = issue ? null : readlinkSync(current);
		if (previous === version) {
			configureHermesSystemEnv(paths, current);
			report(paths, null);
			return true;
		}
		ensureDirectoryWithinTrustedRoot(dirname(dirname(paths.configurationRoot)), root, {
			mode: 0o755,
		});
		closeSync(openTrustedDirectory(root));
		const staging = mkdtempSync(join(root, ".stage-"));
		try {
			const target = join(root, version);
			const cached = existsSync(target);
			const dist = cached ? target : join(staging, "dist");
			if (!cached) fetchRenderer(tag, arch, staging, dist);
			validateRendererTree(dist);
			if (!existsSync(join(dist, "index.html"))) throw new RendererError("missing_index");
			chmodSync(staging, 0o711);
			chmodSync(dist, 0o755);
			const result = spawnRuntimeUserCommand(
				hermesManagedPython(home),
				["-c", CHECK, dist],
				home,
				source,
				options,
			);
			if (result.status !== 0) throw new RendererError("freshness_mismatch");
			if (!cached) renameSync(dist, target);
			const link = join(staging, "current");
			symlinkSync(version, link);
			configureHermesSystemEnv(paths, current);
			renameSync(link, current);
			pruneVersions(root, version, previous);
			report(paths, null);
			return true;
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	} catch (error) {
		let reason = "activation_failed";
		if (error instanceof RendererError) reason = error.message;
		if (error instanceof RuntimeAssetDownloadError)
			reason = error.status === "404" ? "mirror_not_published" : "download_failed";
		report(paths, reason);
		// A mirror can lag a release. Keep serving the last verified UI until the next converge.
		return keepServing();
	}
}
