import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";

export function sha256File(path: string): string | null {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink()) return null;
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return null;
	}
}

export class RuntimeAssetDownloadError extends Error {
	constructor(
		message: string,
		readonly status: string,
	) {
		super(message);
	}
}

export function downloadRuntimeAsset(
	url: string,
	destination: string,
	cwd: string,
	label: string,
	timeout = 300_000,
): void {
	const result = spawnSync(
		"curl",
		[
			"-fsSL",
			"--proto",
			"=https",
			"--tlsv1.2",
			"--retry",
			"3",
			"--write-out",
			"%{http_code}",
			"-o",
			destination,
			url,
		],
		{
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024,
			timeout,
		},
	);
	if (result.status !== 0) {
		const detail = result.stderr?.trim().slice(-2000);
		throw new RuntimeAssetDownloadError(
			`${label} download failed${detail ? `: ${detail}` : ""}`,
			result.stdout,
		);
	}
}
