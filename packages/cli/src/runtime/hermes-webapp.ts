import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateFileAtomic } from "../lib/private-file";
import { ensureDirectoryWithinTrustedRoot, openTrustedDirectory } from "../lib/trusted-directory";
import { readRuntimeAppliedState } from "./applied-state";
import { hermesUiUnit } from "./component-observation";
import { hermesManagedPython } from "./hermes-python";
import type { RuntimePaths } from "./paths";
import { downloadRuntimeAsset, sha256File } from "./runtime-asset";
import { spawnRuntimeUserCommand } from "./runtime-user-command";

// The service state root is private. Hermes must be able to traverse the renderer store.
function store(paths: RuntimePaths) {
	return join(dirname(dirname(paths.configurationRoot)), "opt/clawdi/hermes-webapp");
}

export function hermesWebappIssue(paths: RuntimePaths) {
	if (!existsSync(join(paths.userHome, ".hermes/hermes-agent/gateway/webapp_listener.py")))
		return "code_missing";
	return existsSync(join(store(paths), "current/index.html")) ? null : "bundle_missing";
}

function configureDist(paths: RuntimePaths, current: string) {
	const etc = dirname(paths.configurationRoot);
	const directory = join(etc, "hermes");
	ensureDirectoryWithinTrustedRoot(etc, directory, { mode: 0o755 });
	closeSync(openTrustedDirectory(directory));
	const path = join(directory, ".env");
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o022))
		throw new Error("Untrusted Hermes system environment");
	const before = stat ? readFileSync(path, "utf8") : "";
	const key = /^[ \t]*(?:export[ \t]+)?HERMES_WEBAPP_DIST[ \t]*=.*$/gm;
	const line = `HERMES_WEBAPP_DIST=${current}`;
	const after = key.test(before)
		? before.replace(key, () => line)
		: `${before}${before && !before.endsWith("\n") ? "\n" : ""}${line}\n`;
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
	if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Missing Webapp checksum");
	downloadRuntimeAsset(`${base}/${asset}`, archive, staging, "Hermes Webapp", 60_000);
	if (sha256File(archive) !== hash) throw new Error("Webapp checksum mismatch");
	mkdirSync(dist);
	const tar = spawnSync("tar", ["--no-same-owner", "-xzf", archive, "-C", dist], {
		timeout: 30_000,
	});
	if (tar.status !== 0) throw new Error("Webapp extraction failed");
	chmodSync(staging, 0o711);
	chmodSync(dist, 0o755);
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
	if (issue === "code_missing") return false;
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
		if (!tag || (process.arch !== "x64" && process.arch !== "arm64")) return keepServing();
		const arch = process.arch === "x64" ? "amd64" : "arm64";
		const version = `${tag}-${arch}`;
		if (!issue && readlinkSync(current) === version) {
			configureDist(paths, current);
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
			if (!existsSync(join(dist, "index.html"))) throw new Error("Missing Webapp index");
			const result = spawnRuntimeUserCommand(
				hermesManagedPython(home),
				["-c", CHECK, dist],
				home,
				source,
				options,
			);
			if (result.status !== 0) throw new Error("Webapp freshness mismatch");
			if (!cached) renameSync(dist, target);
			const link = join(staging, "current");
			symlinkSync(version, link);
			configureDist(paths, current);
			renameSync(link, current);
			return true;
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	} catch {
		// A mirror can lag a release. Keep serving the last verified UI until the next converge.
		return keepServing();
	}
}
