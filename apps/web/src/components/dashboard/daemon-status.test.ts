import { expect, test } from "bun:test";
import { daemonSyncErrorHint } from "./daemon-status";

test.each([
	["skill sample scan: ENOENT: no such file or directory", "update"],
	[
		'permanent: Skill "sample" already exists in this Agent\'s Workspace. Move or rename it before linking.',
		"update",
	],
	["permanent: session_origin_required", "update"],
	["permanent: API error 422: Invalid skill_key", "update"],
	[
		"skills retry_wait: OpenClaw workspace resolution requires `openclaw agents list --json`",
		"openclaw",
	],
	[
		"skills retry_wait: Project Skills skipped due to local conflicts: alpha, beta",
		"local-conflicts",
	],
	["session scan: ENOENT: no such file or directory", null],
] as const)("maps sync error %s to %s", (error, hint) => {
	expect(daemonSyncErrorHint(error, "self-managed")).toBe(hint);
	expect(daemonSyncErrorHint(error, "on-clawdi")).toBeNull();
});
