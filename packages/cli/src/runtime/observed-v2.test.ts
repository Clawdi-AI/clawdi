import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { runtimeWatchEventForOutcome } from "../commands/runtime";
import { runtimeStatus } from "../commands/runtime-doctor";
import { getCliVersion } from "../lib/version";
import { hostedHermesDashboardCapabilityLoad } from "../test-support/runtime-harness";
import { routeRuntimeReadinessPort } from "../test-support/runtime-readiness-port";
import {
	readRuntimeAppliedState,
	runtimeAppliedApplyIdentity,
	runtimeContentSha256,
	runtimeMcpConflicts,
	runtimeProviderConflicts,
	runtimeServiceWithdrawals,
	writeRuntimeAppliedState,
} from "./applied-state";
import type { RuntimeApplyContext } from "./apply-identity";
import {
	componentConfigurationRevision,
	persistComponentActivations,
} from "./component-observation";
import { HostedRuntimeHeartbeatSession } from "./heartbeat-observation";
import { HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, loadRemoteRuntimeManifest } from "./manifest-source";
import {
	type HostedRuntimeObserved,
	readComponentServiceState,
	readHostedRuntimeObserved,
	runtimeComponentIsReady,
} from "./observed";
import { getRuntimePaths } from "./paths";
import { runtimeRunConfigPath } from "./run-config";
import {
	buildRuntimeBootStatus,
	readRuntimeBootStatus,
	writeRuntimeBootStatus,
	writeRuntimeWatchStatus,
} from "./state";
import { readSystemdComponentFingerprint } from "./systemd-transaction";
import { GENERATED_RUNTIME_SYSTEMD_FILE_HEADER } from "./systemd-user";
import { recordRuntimeUserActivityScan } from "./user-activity-state";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const roots: string[] = [];

afterEach(() => {
	process.env = { ...originalEnv };
	globalThis.fetch = originalFetch;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function healthyAppliedRuntimePaths(enabledRuntimes: string[] = []) {
	const root = mkdtempSync(join(tmpdir(), "clawdi-observed-v2-watch-error-"));
	roots.push(root);
	process.env.CLAWDI_SERVICE_STATE_DIR = join(root, "state");
	process.env.CLAWDI_RUN_DIR = join(root, "run");
	process.env.CLAWDI_RUNTIME_HOME = join(root, "home");
	process.env.CLAWDI_SYSTEMD_SYSTEM_ROOT = join(root, "systemd");
	const paths = getRuntimePaths({ mode: "hosted" });
	mkdirSync(paths.serviceStateRoot);
	writeRuntimeAppliedState(
		{
			schemaVersion: "clawdi.runtimeAppliedState.v2",
			appliedAt: "2026-08-19T00:00:00.000Z",
			instanceId: "hri_watch_error",
			etag: '"bundle-applied"',
			manifestETag: '"manifest-applied"',
			applyReceiptId: "apply-receipt-watch-error",
			bootNonce: "boot-nonce-watch-error",
			sourceRevision: "d".repeat(64),
			generation: 1,
			contentIdentity: {
				sourcePath: "https://runtime.test/v1/runtime/manifest",
				sha256: "e".repeat(64),
			},
			activated: {},
			providerIds: [],
			projectedProviderIds: {},
		},
		paths,
	);
	writeRuntimeBootStatus(
		buildRuntimeBootStatus(
			{
				mode: "normal",
				status: "ok",
				stage: "final",
				bootId: "boot-watch-error",
				runtimeMode: "hosted",
				activeGeneration: 1,
				instanceId: "hri_watch_error",
				enabledRuntimes,
				errors: [],
				exitCode: 0,
				datasource: "RuntimeSource",
				hostPolicy: {
					source: "file",
					path: paths.hostPolicy,
					exists: true,
					valid: true,
					mode: "hosted",
				},
				timestamp: "2026-08-19T00:00:00.000Z",
			},
			paths,
		),
		paths,
	);
	return paths;
}

describe("hosted runtime observed v2", () => {
	test.each([
		[false, true],
		[true, true],
		[false, false],
	])("joins manager state with incomplete=%s and hotApply=%s", async (incomplete, hotApply) => {
		process.env.CLAWDI_RUNTIME_OPENCLAW_HOT_APPLY = hotApply ? "1" : "0";
		const paths = healthyAppliedRuntimePaths();
		const first = "clawdi-batch-first.service";
		const second = "clawdi-batch-second.service";
		mkdirSync(paths.systemdSystemRoot);
		for (const unit of [first, second])
			writeFileSync(join(paths.systemdSystemRoot, unit), "[Service]\n");
		const root = dirname(paths.systemdSystemRoot);
		const command = join(root, "systemctl");
		const commands = join(root, "commands");
		writeFileSync(
			command,
			`#!/bin/sh
echo "$*" >> '${commands}'
case "$*" in
 *--property=Id*)
  printf 'Id=${second}\\nActiveState=inactive\\nSubState=dead\\n\\n'
  ${incomplete ? "exit 0" : `printf 'Id=${first}\\nActiveState=active\\nSubState=running\\n'`} ;;
 *${first}*) printf 'ActiveState=active\\nSubState=running\\n' ;;
 *) printf 'ActiveState=inactive\\nSubState=dead\\n' ;;
esac
`,
			{ mode: 0o755 },
		);
		process.env.CLAWDI_SYSTEMCTL_PATH = command;
		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.systemd?.units).toEqual([
			expect.objectContaining({ name: first, activeState: "active", status: "ok" }),
			expect.objectContaining({ name: second, activeState: "inactive", status: "unknown" }),
		]);
		expect(readFileSync(commands, "utf8").trim().split("\n")).toHaveLength(
			hotApply ? (incomplete ? 3 : 1) : 2,
		);
	});

	test("reports applied authority and keeps status version separate from the active process", async () => {
		const root = mkdtempSync(join(tmpdir(), "clawdi-observed-v2-"));
		roots.push(root);
		process.env.CLAWDI_SERVICE_STATE_DIR = join(root, "state");
		process.env.CLAWDI_RUN_DIR = join(root, "run");
		process.env.CLAWDI_RUNTIME_HOME = join(root, "home");
		const paths = getRuntimePaths({ mode: "hosted" });
		mkdirSync(paths.serviceStateRoot, { mode: 0o700 });
		chmodSync(paths.serviceStateRoot, 0o700);
		writeRuntimeAppliedState(
			{
				schemaVersion: "clawdi.runtimeAppliedState.v2",
				appliedAt: "2026-07-13T06:00:00.000Z",
				instanceId: "hri_observed",
				etag: '"bundle-applied"',
				manifestETag: '"frozen-companion-manifest"',
				applyReceiptId: "apply-receipt-observed-v2",
				bootNonce: "boot-nonce-observed-v2-01",
				sourceRevision: "a".repeat(64),
				generation: 2,
				applyGeneration: 1,
				contentIdentity: {
					sourcePath: "https://runtime.test/v1/runtime/manifest",
					sha256: "b".repeat(64),
				},
				activated: {},
				providerIds: ["managed"],
				projectedProviderIds: { openclaw: ["managed", "fallback"] },
			},
			paths,
		);
		mkdirSync(dirname(paths.cliBootstrapStatus), { recursive: true });
		writeFileSync(
			paths.cliBootstrapStatus,
			JSON.stringify({
				schemaVersion: "clawdi.cliNpmBootstrapStatus.v1",
				generatedAt: "2026-07-13T06:00:00.000Z",
				status: "installed",
				source: "npm",
				packageSpec: "clawdi@0.0.0-stale",
				registry: "https://registry.npmjs.org",
				npmPrefix: paths.cliNpmPrefix,
				npmCache: paths.cliNpmCache,
				activePath: paths.cliManagedBin,
				activeTarget: join(paths.cliNpmPrefix, "bin", "clawdi"),
				version: "0.0.0-stale",
				verification: {
					verifiedAt: "2026-07-13T06:00:00.000Z",
					device: 0,
					inode: 0,
					size: 0,
					modifiedAtMs: 0,
				},
				previous: null,
				bad: null,
				error: null,
			}),
		);
		chmodSync(paths.cliBootstrapStatus, 0o600);

		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.schemaVersion).toBe("clawdi.hostedRuntimeObserved.v2");
		expect(observed?.activeCliVersion).toBe(getCliVersion());
		expect(observed?.cli?.version).toBe("0.0.0-stale");
		expect(observed?.applied).toEqual({
			etag: '"bundle-applied"',
			sourceRevision: "a".repeat(64),
			generation: 1,
			instanceId: "hri_observed",
			appliedProviderIds: ["managed"],
		});
		expect(JSON.stringify(observed)).not.toContain("b".repeat(64));
		expect(observed?.applied).not.toHaveProperty("contentIdentity");
	});

	test("reports missing applied state as unknown authority", async () => {
		const root = mkdtempSync(join(tmpdir(), "clawdi-observed-v2-legacy-"));
		roots.push(root);
		process.env.CLAWDI_SERVICE_STATE_DIR = join(root, "state");
		process.env.CLAWDI_RUN_DIR = join(root, "run");
		process.env.CLAWDI_RUNTIME_HOME = join(root, "home");
		const observed = await readHostedRuntimeObserved(getRuntimePaths({ mode: "hosted" }));
		expect(observed?.applied).toBeNull();
		expect(observed?.status).toBe("unknown");
	});

	test("keeps last-good runtime healthy when a desired projection fails", async () => {
		const paths = healthyAppliedRuntimePaths();
		writeRuntimeWatchStatus(
			{
				status: "error",
				stage: "final",
				error: "runtime hermes sourced Skill projection failed",
				healthImpact: "resource_projection",
			},
			paths,
		);

		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.status).toBe("ok");
		expect(observed?.convergeError).toBe("runtime hermes sourced Skill projection failed");
	});

	test("keeps transport-only fetch failures diagnostic only for the exact healthy committed runtime", async () => {
		const paths = healthyAppliedRuntimePaths();
		const applied = readRuntimeAppliedState(paths);
		const identity = applied ? runtimeAppliedApplyIdentity(applied) : null;
		const boot = readRuntimeBootStatus(paths).status;
		if (!applied || !identity || !boot) throw new Error("Expected committed fixture");
		const context: RuntimeApplyContext = {
			kind: "context-file",
			backend: "incus",
			identity,
			manifestSource: {
				type: "http",
				url: "https://runtime.example.test/manifest",
				auth: { type: "bearer", token: "fixture" },
			},
		};
		globalThis.fetch = Object.assign(
			async () => {
				throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
			},
			{ preconnect: () => undefined },
		);
		const failure = await loadRemoteRuntimeManifest(paths, { applyContext: context });
		if (!("errors" in failure)) throw new Error("Expected transport failure");
		expect(failure).toMatchObject({ failureKind: "transport", requestedApplyIdentity: identity });
		expect(failure.errors[0]).toContain("fetch failed (ECONNRESET)");
		const event = runtimeWatchEventForOutcome({ kind: "load_failed", failure }, paths);
		if (!event) throw new Error("Expected watch error");
		expect(event).toHaveProperty("healthImpact", "manifest_transport");
		writeRuntimeWatchStatus(event, paths);
		const healthy = await readHostedRuntimeObserved(paths);
		expect(healthy?.status).toBe("ok");
		expect(healthy?.convergeError).toBe(
			"could not fetch runtime manifest: fetch failed (ECONNRESET)",
		);
		expect(runtimeWatchEventForOutcome({ kind: "load_failed", failure }, paths)).toHaveProperty(
			"healthImpact",
			"manifest_transport",
		);
		writeRuntimeWatchStatus({ ...event, stage: "final" }, paths);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		const mutationFailure = runtimeWatchEventForOutcome(
			{ kind: "apply_error", error: "fetch failed" },
			paths,
		);
		if (!mutationFailure) throw new Error("Expected mutation failure");
		expect(mutationFailure).not.toHaveProperty("healthImpact");
		writeRuntimeWatchStatus(mutationFailure, paths);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		const afterMutation = runtimeWatchEventForOutcome({ kind: "load_failed", failure }, paths);
		if (!afterMutation) throw new Error("Expected transport failure after mutation");
		expect(afterMutation).not.toHaveProperty("healthImpact");
		writeRuntimeWatchStatus(afterMutation, paths);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");

		for (const change of [
			{ generation: identity.generation + 1 },
			{ manifestETag: '"other"' },
			{ applyReceiptId: "different-receipt" },
			{ bootNonce: "different-boot-nonce" },
		]) {
			const mismatched = await loadRemoteRuntimeManifest(paths, {
				applyContext: { ...context, identity: { ...identity, ...change } },
			});
			if (!("errors" in mismatched)) throw new Error("Expected transport failure");
			const rejected = runtimeWatchEventForOutcome(
				{ kind: "load_failed", failure: mismatched },
				paths,
			);
			if (!rejected) throw new Error("Expected watch error");
			expect(rejected).not.toHaveProperty("healthImpact");
			writeRuntimeWatchStatus(rejected, paths);
			expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		}
		writeRuntimeWatchStatus(event, paths);
		writeRuntimeAppliedState({ ...applied, sourceRevision: "c".repeat(64) }, paths);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		writeRuntimeAppliedState(applied, paths);
		const nextApplied = {
			...applied,
			generation: applied.generation + 1,
			etag: '"bundle-applied-next"',
			manifestETag: '"manifest-applied-next"',
			applyReceiptId: "apply-receipt-watch-error-next",
			bootNonce: "boot-nonce-watch-error-next",
			sourceRevision: "f".repeat(64),
			contentIdentity: { ...applied.contentIdentity, sha256: "a".repeat(64) },
		};
		writeRuntimeAppliedState(nextApplied, paths);
		expect(readRuntimeBootStatus(paths).status?.activeGeneration).toBe(applied.generation);
		const nextIdentity = runtimeAppliedApplyIdentity(nextApplied);
		if (!nextIdentity) throw new Error("Expected next committed identity");
		writeRuntimeWatchStatus({ status: "applied", stage: "final" }, paths);
		const nextFailure = await loadRemoteRuntimeManifest(paths, {
			applyContext: { ...context, identity: nextIdentity },
		});
		if (!("errors" in nextFailure)) throw new Error("Expected next transport failure");
		const nextEvent = runtimeWatchEventForOutcome(
			{ kind: "load_failed", failure: nextFailure },
			paths,
		);
		if (!nextEvent) throw new Error("Expected next watch error");
		expect(nextEvent).toHaveProperty("healthImpact", "manifest_transport");
		writeRuntimeWatchStatus(nextEvent, paths);
		const afterWatchApply = await readHostedRuntimeObserved(paths);
		expect(afterWatchApply?.status).toBe("ok");
		expect(afterWatchApply?.convergeError).toBe(
			"could not fetch runtime manifest: fetch failed (ECONNRESET)",
		);
		writeRuntimeBootStatus({ ...boot, status: "error" }, paths);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		rmSync(paths.bootStatus);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		writeRuntimeBootStatus(boot, paths);
		rmSync(paths.appliedState);
		expect(runtimeWatchEventForOutcome({ kind: "load_failed", failure }, paths)).not.toHaveProperty(
			"healthImpact",
		);
		expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
	});

	test.each([
		{ status: 401, contentType: HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, body: "unauthorized" },
		{ status: 403, contentType: HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, body: "forbidden" },
		{ status: 503, contentType: HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, body: "unavailable" },
		{ status: 200, contentType: "application/json", body: "{}" },
		{ status: 200, contentType: HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, body: "invalid JSON" },
		{ status: 200, contentType: HOSTED_RUNTIME_BUNDLE_V2_MEDIA_TYPE, body: "{}" },
	])(
		"does not classify HTTP $status or invalid manifest responses as transport-only",
		async ({ status, contentType, body }) => {
			const paths = healthyAppliedRuntimePaths();
			const applied = readRuntimeAppliedState(paths);
			const identity = applied ? runtimeAppliedApplyIdentity(applied) : null;
			if (!identity) throw new Error("Expected applied fixture");
			globalThis.fetch = Object.assign(
				async () =>
					new Response(body, {
						status,
						headers: { "content-type": contentType, etag: '"response"' },
					}),
				{ preconnect: () => undefined },
			);
			const failure = await loadRemoteRuntimeManifest(paths, {
				applyContext: {
					kind: "context-file",
					backend: "incus",
					identity,
					manifestSource: {
						type: "http",
						url: "https://runtime.example.test/manifest",
						auth: { type: "bearer", token: "fixture" },
					},
				},
			});
			if (!("errors" in failure)) throw new Error("Expected rejected response");
			expect(failure).not.toHaveProperty("failureKind");
			const event = runtimeWatchEventForOutcome({ kind: "load_failed", failure }, paths);
			if (!event) throw new Error("Expected watch error");
			expect(event).not.toHaveProperty("healthImpact");
			writeRuntimeWatchStatus(event, paths);
			expect((await readHostedRuntimeObserved(paths))?.status).toBe("error");
		},
	);

	test("reports committed provider conflicts without degrading runtime health", async () => {
		const paths = healthyAppliedRuntimePaths();
		const applied = readRuntimeAppliedState(paths);
		if (!applied) throw new Error("Missing applied state fixture");
		const entries = runtimeProviderConflicts([
			{ runtime: "openclaw", providerId: "banban", code: "native_provider_exists" },
			{ runtime: "hermes", providerId: "banban", code: "native_credential_pool_conflict" },
			{ runtime: "hermes", providerId: "Not A Wire ID", code: "native_provider_exists" },
		]);
		expect(entries.map(({ runtime }) => runtime)).toEqual(["hermes", "openclaw"]);
		expect(() =>
			writeRuntimeAppliedState({ ...applied, providerConflicts: [...entries].reverse() }, paths),
		).toThrow("unique and sorted");
		writeRuntimeAppliedState({ ...applied, providerConflicts: entries }, paths);
		writeRuntimeWatchStatus({ status: "applied", stage: "final" }, paths);

		expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("providerConflicts");
		const observed = await readHostedRuntimeObserved(paths, { includeProviderConflicts: true });
		expect(observed?.status).toBe("ok");
		expect(observed?.convergeError).toBeUndefined();
		expect(observed?.providerConflicts).toEqual({ schemaVersion: 1, entries });
	});

	test("keeps MCP conflicts in local status and out of Cloud observations and heartbeat events", async () => {
		const paths = healthyAppliedRuntimePaths();
		process.env.CLAWDI_RUNTIME_MODE = "hosted";
		const applied = readRuntimeAppliedState(paths);
		if (!applied) throw new Error("Missing applied state fixture");
		const entries = runtimeMcpConflicts([
			{ runtime: "openclaw", serverName: "search.proxy", code: "native_mcp_server_exists" },
			{ runtime: "hermes", serverName: "clawdi", code: "native_mcp_server_exists" },
			{ runtime: "hermes", serverName: "clawdi", code: "native_mcp_server_exists" },
		]);
		expect(entries).toHaveLength(2);
		expect(() =>
			writeRuntimeAppliedState({ ...applied, mcpConflicts: [...entries].reverse() }, paths),
		).toThrow("unique and sorted");
		writeRuntimeAppliedState(
			{ ...applied, etag: `"sha256:${applied.sourceRevision}"`, mcpConflicts: entries },
			paths,
		);
		writeRuntimeWatchStatus({ status: "applied", stage: "final" }, paths);
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			await runtimeStatus({ json: true });
			expect(JSON.parse(String(output.mock.calls[0]?.[0])).mcpConflicts).toEqual(entries);
		} finally {
			output.mockRestore();
		}
		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.status).toBe("ok");
		expect(observed).not.toHaveProperty("mcpConflicts");
		expect(observed?.convergeError).toBeUndefined();
		const session = new HostedRuntimeHeartbeatSession({ environmentId: "mcp-conflict", paths });
		const heartbeat = await session.nextEvent();
		expect(heartbeat?.event.status).toBe("ok");
		expect(heartbeat?.event).not.toHaveProperty("mcpConflicts");
		expect(heartbeat?.payloadJson).not.toContain("mcpConflicts");
	});

	test.skipIf(process.getuid?.() === 0)(
		"tenant runtime status works without access to private applied state",
		async () => {
			const paths = healthyAppliedRuntimePaths();
			process.env.CLAWDI_RUNTIME_MODE = "hosted";
			chmodSync(paths.appliedState, 0o000);
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				await runtimeStatus({ json: true });
				expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
					schemaVersion: "clawdi.runtimeStatus.v1",
					status: { status: "ok" },
				});
			} finally {
				output.mockRestore();
				chmodSync(paths.appliedState, 0o600);
			}
		},
	);

	test("reports committed service withdrawals without degrading runtime health", async () => {
		const paths = healthyAppliedRuntimePaths();
		const applied = readRuntimeAppliedState(paths);
		if (!applied) throw new Error("Missing applied state fixture");
		const entries = runtimeServiceWithdrawals([
			{ runtime: "openclaw", service: "dashboard" },
			{ runtime: "hermes", service: "dashboard" },
			{ runtime: "hermes", service: "dashboard" },
			{ runtime: "hermes", service: "gateway" },
		]);
		expect(entries).toEqual([
			{ runtime: "hermes", service: "dashboard" },
			{ runtime: "openclaw", service: "dashboard" },
		]);
		expect(() =>
			writeRuntimeAppliedState({ ...applied, serviceWithdrawals: [...entries].reverse() }, paths),
		).toThrow("unique and sorted");
		expect(() => writeRuntimeAppliedState({ ...applied, serviceWithdrawals: [] }, paths)).toThrow();
		writeRuntimeAppliedState({ ...applied, serviceWithdrawals: entries }, paths);
		writeRuntimeWatchStatus({ status: "applied", stage: "final" }, paths);

		expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("serviceWithdrawals");
		const observed = await readHostedRuntimeObserved(paths, { includeServiceWithdrawals: true });
		expect(observed?.status).toBe("ok");
		expect(observed?.convergeError).toBeUndefined();
		expect(observed?.serviceWithdrawals).toEqual({ schemaVersion: 1, entries });

		// A later healthy generation commits without the field and stops reporting it.
		writeRuntimeAppliedState(applied, paths);
		expect(
			await readHostedRuntimeObserved(paths, { includeServiceWithdrawals: true }),
		).not.toHaveProperty("serviceWithdrawals");
	});

	test("reports durable Hermes user activity through the existing observation contract", async () => {
		const paths = healthyAppliedRuntimePaths(["hermes"]);
		process.env.CLAWDI_STATE_DIR = join(paths.serviceStateRoot, "activity");
		recordRuntimeUserActivityScan({
			agentType: "hermes",
			userActivity: {
				lastUserInputAt: "2026-08-19T01:00:00.000Z",
				recentUserInputCount: 3,
				complete: true,
			},
			complete: true,
			observedAt: new Date("2026-08-19T02:00:00.000Z"),
		});

		expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("userActivity");
		expect(
			(await readHostedRuntimeObserved(paths, { includeUserActivity: true }))?.userActivity,
		).toEqual({
			schemaVersion: 1,
			classifierVersion: 2,
			classification: "known_last_user_input",
			lastUserInputAt: "2026-08-19T01:00:00.000Z",
			recentUserInputCount: 3,
			observedAt: "2026-08-19T02:00:00.000Z",
			completeAt: "2026-08-19T02:00:00.000Z",
			enabledRuntimes: ["hermes"],
		});
	});

	test.each([
		["2026-08-19T01:55:00.000Z", 5],
		["2026-08-19T01:53:59.000Z", null],
	])(
		"combines counts from a Hermes scan at %s only within the allowed skew",
		async (hermesObservedAt, count) => {
			const paths = healthyAppliedRuntimePaths(["hermes", "openclaw"]);
			process.env.CLAWDI_STATE_DIR = join(paths.serviceStateRoot, "activity");
			for (const [agentType, observedAt, recentUserInputCount] of [
				["hermes", hermesObservedAt, 2],
				["openclaw", "2026-08-19T02:00:00.000Z", 3],
			] as const) {
				recordRuntimeUserActivityScan({
					agentType,
					userActivity: {
						lastUserInputAt: "2026-08-19T01:50:00.000Z",
						recentUserInputCount,
						complete: true,
					},
					complete: true,
					observedAt: new Date(observedAt),
				});
			}
			expect(
				(await readHostedRuntimeObserved(paths, { includeUserActivity: true }))?.userActivity,
			).toMatchObject({
				classification: "known_last_user_input",
				recentUserInputCount: count,
				observedAt: "2026-08-19T02:00:00.000Z",
			});
		},
	);

	test("reports an untyped watch apply failure as unhealthy", async () => {
		const paths = healthyAppliedRuntimePaths();
		writeRuntimeWatchStatus(
			{
				status: "error",
				stage: "final",
				error: "runtime apply failed",
			},
			paths,
		);

		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.status).toBe("error");
		expect(observed?.convergeError).toBe("runtime apply failed");
	});

	test.each([
		{
			runtime: "openclaw",
			unit: "openclaw-gateway.service",
			ready: { ready: true },
			pending: [{ ready: false }, { ok: true }],
		},
		{
			runtime: "hermes",
			unit: "clawdi-hermes-dashboard.service",
			ready: {
				gateway_running: true,
				gateway_state: "running",
				auth_required: true,
				auth_providers: ["self-hosted"],
			},
			pending: [
				{
					gateway_running: true,
					gateway_state: "starting",
					auth_required: true,
					auth_providers: ["self-hosted"],
				},
				{
					gateway_running: false,
					gateway_state: "running",
					auth_required: true,
					auth_providers: ["self-hosted"],
				},
				{
					gateway_running: true,
					gateway_state: "running",
					auth_required: false,
					auth_providers: [],
				},
			],
		},
	])(
		"requires $runtime serving readiness after systemd activation",
		async ({ runtime, unit, ready, pending }) => {
			const paths = healthyAppliedRuntimePaths([runtime]);
			const identity = userInfo();
			process.env.CLAWDI_RUNTIME_USER = identity.username;
			// Bun's username follows USER; numeric credentials identify the actual test process.
			process.env.CLAWDI_RUNTIME_UID = String(identity.uid);
			process.env.CLAWDI_RUNTIME_GID = String(identity.gid);
			mkdirSync(paths.systemdUserRoot, { recursive: true });
			writeFileSync(join(paths.systemdUserRoot, unit), GENERATED_RUNTIME_SYSTEMD_FILE_HEADER);
			const gatewayUnit = join(paths.systemdUserRoot, "hermes-gateway.service");
			const hermesConfigPath = join(paths.userHome, ".hermes", "config.yaml");
			const writeHermesAuthProvider = () => {
				mkdirSync(dirname(hermesConfigPath), { recursive: true });
				writeFileSync(
					hermesConfigPath,
					"dashboard:\n  oauth:\n    self_hosted:\n      issuer: https://api.example.test/v2/hermes/oidc\n      client_id: test\n",
				);
			};

			if (unit === "clawdi-hermes-dashboard.service") {
				writeFileSync(gatewayUnit, GENERATED_RUNTIME_SYSTEMD_FILE_HEADER);
				writeHermesAuthProvider();
			}
			const systemctl = join(paths.userHome, "systemctl");
			writeFileSync(
				systemctl,
				"#!/bin/sh\nprintf 'ActiveState=active\nSubState=running\nLoadState=loaded\nNeedDaemonReload=no\nJob=\nInvocationID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'\n",
				{
					mode: 0o700,
				},
			);
			process.env.CLAWDI_SYSTEMCTL_PATH = systemctl;
			let body: unknown = ready;
			let mutateParent: (() => void) | undefined;
			let uiStatus = 200;
			let probeStatus = 200;
			let nativeStatus: unknown;
			let probeWait: Promise<void> | undefined;
			let releaseProbe: (() => void) | undefined;
			let statusRequests = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (probeWait) await probeWait;
					const mutate = mutateParent;
					mutateParent = undefined;
					mutate?.();
					const path = new URL(request.url).pathname;
					if (path === "/api/status") statusRequests++;
					if (path === "/native-status")
						return new Response(
							typeof nativeStatus === "string" ? nativeStatus : JSON.stringify(nativeStatus),
						);
					if (path === "/" && request.method === "HEAD") return new Response(null, { status: 405 });
					if (path === "/")
						return new Response(null, { status: 302, headers: { Location: "/login" } });
					if (path === "/login" || path === "/control/")
						return new Response("<!doctype html><html></html>", {
							status: uiStatus,
							headers: { "Content-Type": "text/html" },
						});
					if (path !== "/readyz" && path !== "/api/status")
						return new Response(null, { status: 404 });
					return new Response(typeof body === "string" ? body : JSON.stringify(body), {
						status: probeStatus,
					});
				},
			});
			const restoreReadinessPort =
				runtime === "hermes"
					? routeRuntimeReadinessPort(paths.userHome, 9119, server.port)
					: () => {};
			const configPath = join(paths.userHome, ".openclaw", "openclaw.json");
			mkdirSync(dirname(configPath), { recursive: true });
			const config = `{ // Native OpenClaw configuration supports JSON5.
  gateway: { port: ${server.port}, controlUi: { basePath: '/control' } },
}`;
			writeFileSync(configPath, config);
			try {
				for (const response of [...pending, null, "not JSON", ready, ...pending]) {
					body = response;
					statusRequests = 0;
					const observed = await readHostedRuntimeObserved(paths);
					expect(
						observed?.systemd?.units.find((candidate) => candidate.name === unit)?.activeState,
					).toBe("active");
					expect(observed?.status).toBe(response === ready ? "ok" : "unknown");
					if (runtime === "hermes") {
						expect(statusRequests).toBe(1);
						if (response === pending[0] || response === pending[1]) {
							expect(
								observed?.systemd?.units.find((candidate) => candidate.name === unit)?.status,
							).toBe("unknown");
							expect(
								observed?.systemd?.units.find(
									(candidate) => candidate.name === "hermes-gateway.service",
								),
							).toMatchObject({
								status: "ok",
							});
						}
					}
				}
				body = ready;
				const idleWatch = {
					schemaVersion: "clawdi.runtimeWatchStatus.v1",
					event: { status: "not_modified" },
					timestamp: "2026-09-12T00:00:00.000Z",
				};
				writeFileSync(paths.runtimeWatchStatus, JSON.stringify(idleWatch));
				mutateParent = () =>
					writeFileSync(
						paths.runtimeWatchStatus,
						JSON.stringify({ ...idleWatch, timestamp: "2026-09-12T00:00:15.000Z" }),
					);
				expect((await readHostedRuntimeObserved(paths))?.status).toBe("ok");
				const parent = readRuntimeAppliedState(paths);
				if (!parent) throw new Error("Expected applied fixture");
				const healthyEvent = {
					schemaVersion: "clawdi.runtimeWatchEvent.v1",
					status: "applied",
					instanceId: parent.instanceId,
					generation: parent.generation,
					etag: parent.etag,
					sourceRevision: parent.sourceRevision,
					sourcePath: parent.contentIdentity.sourcePath,
					selfReexec: false,
					systemdApply: { applied: true },
					convergence: {},
					cliUpdate: { selfReexec: false },
				};
				const successfulPoll = {
					schemaVersion: "clawdi.runtimeWatchEvent.v1",
					status: "not_modified",
					instanceId: parent.instanceId,
					generation: parent.generation,
					etag: parent.etag,
					sourceRevision: parent.sourceRevision,
					sourcePath: parent.contentIdentity.sourcePath,
					selfReexec: false,
				};
				writeFileSync(
					paths.runtimeWatchStatus,
					JSON.stringify({ ...idleWatch, event: healthyEvent }),
				);
				mutateParent = () =>
					writeFileSync(
						paths.runtimeWatchStatus,
						JSON.stringify({ ...idleWatch, event: successfulPoll }),
					);
				expect(await readHostedRuntimeObserved(paths)).toBeNull();
				process.env.CLAWDI_RUNTIME_OPENCLAW_HOT_APPLY = "1";
				for (const extra of [
					{},
					{ generation: parent.generation + 1 },
					{ etag: "changed" },
					{ sourceRevision: "f".repeat(64) },
					{ sourcePath: "different" },
					{ selfReexec: true },
					{ healthImpact: "manifest_transport" },
					{ error: "failed" },
					{ convergence: { agentPlugins: { status: "failed" } } },
				]) {
					writeFileSync(
						paths.runtimeWatchStatus,
						JSON.stringify({ ...idleWatch, event: healthyEvent }),
					);
					mutateParent = () =>
						writeFileSync(
							paths.runtimeWatchStatus,
							JSON.stringify({ ...idleWatch, event: { ...successfulPoll, ...extra } }),
						);
					const captured = await readHostedRuntimeObserved(paths);
					if (Object.keys(extra).length === 0) expect(captured?.status).toBe("ok");
					else expect(captured).toBeNull();
				}
				delete process.env.CLAWDI_RUNTIME_OPENCLAW_HOT_APPLY;
				writeFileSync(paths.runtimeWatchStatus, JSON.stringify(idleWatch));

				mutateParent = () =>
					writeRuntimeAppliedState({ ...parent, appliedAt: "2026-09-12T12:00:00.000Z" }, paths);
				expect(await readHostedRuntimeObserved(paths)).toBeNull();
				writeRuntimeAppliedState(parent, paths);
				mutateParent = () =>
					writeFileSync(
						paths.runtimeWatchStatus,
						JSON.stringify({ event: { status: "error", error: "apply failed during probe" } }),
					);
				expect(await readHostedRuntimeObserved(paths)).toBeNull();
				rmSync(paths.runtimeWatchStatus);
				probeStatus = 503;
				const unavailable = await readHostedRuntimeObserved(paths);
				expect(unavailable?.status).toBe("unknown");
				if (runtime === "hermes")
					expect(
						unavailable?.systemd?.units.find((candidate) => candidate.name === unit)?.error,
					).toBe("Runtime readiness probe: HTTP 503");
				probeStatus = 200;
				if (unit === "openclaw-gateway.service") {
					// The old native status command proves handshake admission independently of channels.
					mkdirSync(paths.userLocalBin, { recursive: true });
					const statusCommand = join(paths.userLocalBin, "openclaw");
					writeFileSync(
						statusCommand,
						`#!/bin/sh
[ "$*" = "gateway status --json --timeout 3000" ] || exit 1
[ "$OPENCLAW_CONFIG_PATH" = "$HOME/.openclaw/openclaw.json" ] || exit 1
exec curl --disable --noproxy '*' --fail --silent http://127.0.0.1:${server.port}/native-status
`,
						{ mode: 0o700 },
					);
					const connected = {
						rpc: {
							ok: true,
							kind: "connect",
							capability: "connected_no_operator_scope",
							auth: { role: "operator", scopes: [] },
							url: `ws://127.0.0.1:${server.port}`,
						},
					};
					body = { ready: false, failing: ["telegram"], eventLoop: { degraded: false } };
					probeStatus = 503;
					for (const response of [
						connected,
						{ rpc: { ok: false } },
						{ rpc: { ...connected.rpc, url: "ws://other.example.test:18789" } },
						{ ok: true },
						null,
						"not JSON",
						connected,
					]) {
						nativeStatus = response;
						expect((await readHostedRuntimeObserved(paths))?.status).toBe(
							response === connected ? "ok" : "unknown",
						);
					}
					uiStatus = 503;
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					uiStatus = 200;
					probeStatus = 200;
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					probeStatus = 503;
					for (const invalid of [
						{ ready: false, failing: ["gateway-draining"] },
						{ ready: false, failing: [] },
						{ ready: false, failing: [null] },
						{ ok: true },
						"<html>Control UI</html>",
					]) {
						body = invalid;
						expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					}
					body = { ready: false, failing: ["startup-sidecars"] };
					// Official startup admission returns a failed native handshake, even with a serving UI.
					nativeStatus = { rpc: { ok: false } };
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					rmSync(statusCommand);
					body = ready;
					probeStatus = 200;
					for (const status of [503, 404, 302, 200]) {
						uiStatus = status;
						expect((await readHostedRuntimeObserved(paths))?.status).toBe(
							status === 200 ? "ok" : "unknown",
						);
					}
					// An absent or stale optional manifest cache must not override native configuration.
					mkdirSync(dirname(paths.manifestLastGood), { recursive: true });
					writeFileSync(
						paths.manifestLastGood,
						JSON.stringify({ manifest: { system: { openclawControlUiBasePath: "/stale" } } }),
					);
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("ok");
					for (const invalid of ["{}", "not JSON"]) {
						writeFileSync(configPath, invalid);
						expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					}
					rmSync(configPath);
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					// Native includes are resolved by OpenClaw's existing config command contract.
					mkdirSync(paths.userLocalBin, { recursive: true });
					const nativeCommand = join(paths.userLocalBin, "openclaw");
					writeFileSync(
						nativeCommand,
						`#!/bin/sh
[ "$*" = "config get gateway --json" ] || exit 1
[ "$OPENCLAW_CONFIG_PATH" = "$HOME/.openclaw/openclaw.json" ] || exit 1
printf '%s' '{"port":${server.port},"controlUi":{"basePath":"/control"}}'
`,
						{ mode: 0o700 },
					);
					for (const included of [
						{ $include: "native.json" },
						{ gateway: { $include: "gateway.json" } },
						{ gateway: { port: server.port, controlUi: { $include: "ui.json" } } },
					]) {
						writeFileSync(configPath, JSON.stringify(included));
						expect((await readHostedRuntimeObserved(paths))?.status).toBe("ok");
					}
					rmSync(nativeCommand);
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
					writeFileSync(configPath, config);
					// An HTTP server that accepts but never replies must not freeze observation.
					probeWait = new Promise<void>((resolve) => {
						releaseProbe = resolve;
					});
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
				} else {
					const nativeStatePath = join(paths.userHome, ".hermes", "gateway_state.json");
					const currentPlatform = {
						state: "connected",
						writer_pid: 101,
						writer_start_time: 200,
					} as const;
					const writePlatformState = (platforms: Record<string, unknown>) =>
						writeFileSync(
							nativeStatePath,
							JSON.stringify({ gateway_state: "running", pid: 101, start_time: 200, platforms }),
						);
					for (const config of [
						"discord:\n  enabled: true\n",
						"platforms:\n  discord:\n    enabled: true\n",
					]) {
						writeHermesAuthProvider();
						writeFileSync(hermesConfigPath, readFileSync(hermesConfigPath, "utf8") + config);
						for (const platform of [
							currentPlatform,
							{ ...currentPlatform, state: "fatal" },
							{ ...currentPlatform, state: "connecting" },
							{ ...currentPlatform, state: "retrying" },
							{ ...currentPlatform, writer_pid: 99 },
							{ ...currentPlatform, writer_start_time: 100 },
							undefined,
						] as const) {
							writePlatformState({ discord: platform });
							const observed = await readHostedRuntimeObserved(paths, {
								includeIntegrations: true,
							});
							expect(observed?.status).toBe("ok");
							expect(observed?.integrations).toEqual({
								schemaVersion: 1,
								entries: [
									{
										kind: "channel",
										runtime: "hermes",
										integration: "discord",
										state:
											platform?.writer_pid === 101 && platform.writer_start_time === 200
												? platform.state
												: "unknown",
									},
								],
							});
						}
					}
					writeHermesAuthProvider();
					writeFileSync(
						hermesConfigPath,
						`${readFileSync(hermesConfigPath, "utf8")}telegram:\n  enabled: true\n`,
					);
					for (const state of ["retrying", "fatal"] as const) {
						writePlatformState({ telegram: { ...currentPlatform, state } });
						const observed = await readHostedRuntimeObserved(paths, { includeIntegrations: true });
						expect(observed?.status).toBe("ok");
						expect(observed?.integrations?.entries).toEqual([
							{ kind: "channel", runtime: "hermes", integration: "telegram", state },
						]);
						expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("integrations");
					}
					// Heartbeat emission also validates the bundle ETag against its source revision.
					writeRuntimeAppliedState({ ...parent, etag: `"sha256:${parent.sourceRevision}"` }, paths);
					const heartbeat = new HostedRuntimeHeartbeatSession({
						environmentId: "environment-integrations",
						paths,
					});
					const buffered = await heartbeat.nextEvent();
					expect(buffered?.event.integrations?.entries[0]?.state).toBe("fatal");
					expect(buffered?.event).not.toHaveProperty("runtimeRestart");
					const drainStatus = {
						...ready,
						gateway_running: true,
						gateway_state: "draining",
						gateway_pid: 101,
					};
					const drainState = {
						gateway_state: "draining",
						pid: 101,
						start_time: 200,
						restart_requested: true,
						updated_at: new Date().toISOString(),
						active_work: [{ kind: "chat" }],
						platforms: { telegram: { ...currentPlatform, state: "retrying" } },
					};
					const restart = {
						schemaVersion: 1,
						entries: [
							{
								runtime: "hermes",
								reason: "upstream_restart_drain",
								activeWork: 1,
								budgetSeconds: 1875,
							},
						],
					} satisfies NonNullable<HostedRuntimeObserved["runtimeRestart"]>;
					body = drainStatus;
					writeFileSync(nativeStatePath, JSON.stringify(drainState));
					const draining = await readHostedRuntimeObserved(paths, {
						includeRuntimeRestart: true,
						includeIntegrations: true,
					});
					expect(draining?.status).toBe("ok");
					expect(draining?.runtimeRestart).toEqual(restart);
					expect(draining?.integrations?.entries[0]?.state).toBe("retrying");
					expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("runtimeRestart");
					if (buffered) heartbeat.acknowledge(buffered.event.eventId);
					expect((await heartbeat.nextEvent())?.event.runtimeRestart).toEqual(restart);
					for (const extra of [
						{ restart_requested: false },
						{ restart_requested: undefined },
						{ updated_at: new Date(Date.now() - 91_000).toISOString() },
						{ pid: 999 },
						{ gateway_state: "stopped" },
					]) {
						writeFileSync(nativeStatePath, JSON.stringify({ ...drainState, ...extra }));
						const rejected = await readHostedRuntimeObserved(paths, {
							includeRuntimeRestart: true,
						});
						expect(rejected?.status).toBe("unknown");
						expect(rejected).not.toHaveProperty("runtimeRestart");
					}
					writeFileSync(nativeStatePath, JSON.stringify(drainState));
					for (const extra of [
						{ gateway_running: false },
						{ gateway_state: "stopping" },
						{ gateway_state: "stopped" },
						{ gateway_state: "degraded" },
						{ gateway_state: "startup_failed" },
						{ auth_required: false },
					]) {
						body = { ...drainStatus, ...extra };
						const rejected = await readHostedRuntimeObserved(paths, {
							includeRuntimeRestart: true,
						});
						expect(rejected?.status).toBe("unknown");
						expect(rejected).not.toHaveProperty("runtimeRestart");
					}
					body = drainStatus;
					uiStatus = 503;
					const missingDrainLogin = await readHostedRuntimeObserved(paths, {
						includeRuntimeRestart: true,
					});
					expect(missingDrainLogin?.status).toBe("unknown");
					expect(missingDrainLogin).not.toHaveProperty("runtimeRestart");
					uiStatus = 200;
					writeHermesAuthProvider();
					writeFileSync(
						hermesConfigPath,
						`${readFileSync(hermesConfigPath, "utf8")}agent:\n  restart_after_turn_timeout: 3000\n`,
					);
					const noDrainChannels = await readHostedRuntimeObserved(paths, {
						includeRuntimeRestart: true,
					});
					expect(noDrainChannels?.status).toBe("ok");
					expect(noDrainChannels?.runtimeRestart?.entries[0]?.budgetSeconds).toBe(2400);
					body = ready;
					writeHermesAuthProvider();
					writeFileSync(
						hermesConfigPath,
						`${readFileSync(hermesConfigPath, "utf8")}telegram:\n  enabled: true\n`,
					);
					writeFileSync(nativeStatePath, JSON.stringify({ gateway_state: "stopped", pid: 101 }));
					const stopped = await readHostedRuntimeObserved(paths, { includeIntegrations: true });
					expect(stopped?.status).toBe("unknown");
					expect(stopped?.integrations?.entries[0]?.state).toBe("unknown");
					rmSync(nativeStatePath);
					expect(
						(await readHostedRuntimeObserved(paths, { includeIntegrations: true }))?.status,
					).toBe("unknown");
					writeHermesAuthProvider();
					writePlatformState({
						whatsapp: { state: "fatal", error_code: "whatsapp_not_paired", writer_pid: 99 },
					});
					const noPlatforms = await readHostedRuntimeObserved(paths, { includeIntegrations: true });
					expect(noPlatforms?.status).toBe("ok");
					expect(noPlatforms).not.toHaveProperty("integrations");
					rmSync(nativeStatePath);
					body = {
						gateway_running: false,
						gateway_state: "stopped",
						auth_required: true,
						auth_providers: ["self-hosted"],
					};
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(true);
					writeFileSync(hermesConfigPath, "dashboard: {}\n");
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(false);
					writeHermesAuthProvider();
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(true);
					body = {
						gateway_running: false,
						gateway_state: "stopped",
						auth_required: true,
						auth_providers: ["self-hosted", "nous"],
					};
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(false);
					writeHermesAuthProvider();
					body = {
						gateway_running: false,
						gateway_state: "stopped",
						auth_required: true,
						auth_providers: ["self-hosted"],
					};
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(true);
					uiStatus = 503;
					expect(await runtimeComponentIsReady("hermes-ui", paths)).toBe(false);
					const missingLogin = await readHostedRuntimeObserved(paths);
					expect(
						missingLogin?.systemd?.units.find((candidate) => candidate.name === unit)?.error,
					).toBe("Runtime readiness probe: HTTP 503");
					uiStatus = 200;
					body = ready;
					probeWait = new Promise<void>((resolve) => {
						releaseProbe = resolve;
					});
					const timedOut = await readHostedRuntimeObserved(paths);
					expect(timedOut?.status).toBe("unknown");
					expect(timedOut?.systemd?.units.find((candidate) => candidate.name === unit)?.error).toBe(
						"Runtime readiness probe: timeout (3000ms)",
					);
					releaseProbe?.();
					probeWait = undefined;
					writeFileSync(
						systemctl,
						`#!/bin/sh
case "$*" in
  *hermes-gateway.service*) printf 'ActiveState=activating\\nSubState=start\\n' ;;
  *) printf 'ActiveState=active\\nSubState=running\\n' ;;
esac
`,
						{ mode: 0o700 },
					);
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
				}
			} finally {
				releaseProbe?.();
				await server.stop(true);
				try {
					expect((await readHostedRuntimeObserved(paths))?.status).toBe("unknown");
				} finally {
					restoreReadinessPort();
				}
			}
		},
	);

	test("requires boot-selected services when the receipt has no activation inventory", async () => {
		const paths = healthyAppliedRuntimePaths(["hermes"]);
		const observed = await readHostedRuntimeObserved(paths);
		expect(observed?.status).toBe("unknown");
		expect(observed?.systemd?.units.map((unit) => unit.name)).toEqual([
			"clawdi-hermes-dashboard.service",
			"hermes-gateway.service",
		]);
	});

	test("keeps missing and truncated applied services from reporting healthy", async () => {
		const paths = healthyAppliedRuntimePaths();
		const applied = readRuntimeAppliedState(paths);
		if (!applied) throw new Error("Fixture is missing applied state");
		writeRuntimeAppliedState(
			{ ...applied, activated: { "hermes-gateway.service": "a".repeat(64) } },
			paths,
		);
		const identity = userInfo();
		process.env.CLAWDI_RUNTIME_USER = identity.username;
		process.env.CLAWDI_RUNTIME_UID = String(identity.uid);
		process.env.CLAWDI_RUNTIME_GID = String(identity.gid);
		mkdirSync(paths.userHome, { recursive: true });
		const systemctl = join(paths.userHome, "systemctl");
		writeFileSync(
			systemctl,
			`#!/bin/sh
case "$*" in
  *hermes-gateway.service*) printf 'ActiveState=inactive\\nSubState=dead\\n' ;;
  *) printf 'ActiveState=active\\nSubState=running\\n' ;;
esac
`,
			{ mode: 0o700 },
		);
		process.env.CLAWDI_SYSTEMCTL_PATH = systemctl;
		const missing = await readHostedRuntimeObserved(paths);
		expect(missing?.status).toBe("unknown");
		expect(missing?.systemd?.units).toMatchObject([
			{ name: "hermes-gateway.service", activeState: "inactive" },
		]);
		mkdirSync(paths.systemdUserRoot, { recursive: true });
		for (let index = 0; index < 31; index += 1) {
			writeFileSync(
				join(paths.systemdUserRoot, `clawdi-extra-${index}.service`),
				GENERATED_RUNTIME_SYSTEMD_FILE_HEADER,
			);
		}
		const truncated = await readHostedRuntimeObserved(paths);
		expect(truncated?.truncated).toBe(true);
		expect(truncated?.systemd?.units.some((unit) => unit.name === "hermes-gateway.service")).toBe(
			false,
		);
		expect(truncated?.status).toBe("unknown");
	});

	test("reports complete systemd counts with representative scoped truncation", async () => {
		const root = mkdtempSync(join(tmpdir(), "clawdi-observed-v2-truncation-"));
		roots.push(root);
		process.env.CLAWDI_SERVICE_STATE_DIR = join(root, "state");
		process.env.CLAWDI_RUN_DIR = join(root, "run");
		process.env.CLAWDI_RUNTIME_HOME = join(root, "home");
		process.env.CLAWDI_RUNTIME_USER = userInfo().username;
		process.env.CLAWDI_RUNTIME_UID = String(userInfo().uid);
		process.env.CLAWDI_RUNTIME_GID = String(userInfo().gid);
		process.env.CLAWDI_SYSTEMD_SYSTEM_ROOT = join(root, "systemd");
		const paths = getRuntimePaths({ mode: "hosted" });
		mkdirSync(paths.serviceStateRoot, { recursive: true });
		mkdirSync(paths.systemdSystemRoot, { recursive: true });
		mkdirSync(paths.systemdUserRoot, { recursive: true });
		const systemctl = join(root, "systemctl");
		writeFileSync(systemctl, "#!/bin/sh\nprintf 'ActiveState=active\\nSubState=running\\n'\n");
		chmodSync(systemctl, 0o700);
		process.env.CLAWDI_SYSTEMCTL_PATH = systemctl;
		for (let index = 0; index < 31; index += 1) {
			const suffix = index.toString().padStart(2, "0");
			writeFileSync(join(paths.systemdSystemRoot, `clawdi-system-${suffix}.service`), "");
			writeFileSync(join(paths.systemdUserRoot, `clawdi-user-${suffix}.service`), "");
		}

		const observed = await readHostedRuntimeObserved(paths);

		expect(observed?.truncated).toBe(true);
		expect(observed?.systemd?.unitCount).toBe(62);
		expect(observed?.systemd?.units).toHaveLength(30);
		expect(observed?.systemd?.units.filter((unit) => unit.scope === "system")).toHaveLength(15);
		expect(observed?.systemd?.units.filter((unit) => unit.scope === "user")).toHaveLength(15);
	});
});

test.each(["hermes", "webapp", "openclaw"] as const)(
	"shares one identity-bound %s serving sample with component proof",
	async (modeName) => {
		const runtime = modeName === "webapp" ? "hermes" : modeName;
		const paths = healthyAppliedRuntimePaths([runtime]);
		const originalBoot = readRuntimeBootStatus(paths).status;
		if (!originalBoot) throw new Error("Expected boot fixture");
		const identity = userInfo();
		process.env.CLAWDI_RUNTIME_USER = identity.username;
		process.env.CLAWDI_RUNTIME_UID = String(identity.uid);
		process.env.CLAWDI_RUNTIME_GID = String(identity.gid);
		const component = runtime === "hermes" ? "hermes-ui" : "openclaw-ui";
		const unit =
			modeName === "webapp"
				? "hermes-gateway.service"
				: runtime === "hermes"
					? "clawdi-hermes-dashboard.service"
					: "openclaw-gateway.service";
		mkdirSync(paths.systemdUserRoot, { recursive: true });
		writeFileSync(
			join(paths.systemdUserRoot, unit),
			`${GENERATED_RUNTIME_SYSTEMD_FILE_HEADER}\n[Service]\nExecStart=/fixture\n`,
		);
		const invocationPath = join(paths.userHome, "invocation");
		const managerConfigPath = join(paths.userHome, "manager-config");
		const nativeConfigPath = join(
			paths.userHome,
			runtime === "hermes" ? ".hermes/config.yaml" : ".openclaw/openclaw.json",
		);
		const nativeConfig =
			runtime === "hermes"
				? "webapp: {enabled: true, port: 9119}\ndashboard:\n  oauth:\n    self_hosted:\n      client_id: fixture\n  trusted_proxies: [127.0.0.1]\n"
				: JSON.stringify({ gateway: { port: 18789, auth: { token: "fixture" } } });
		mkdirSync(dirname(nativeConfigPath), { recursive: true });
		let resetDesiredConfiguration = () => {};
		const resetConfiguration = () => {
			writeFileSync(invocationPath, "a".repeat(32));
			writeFileSync(managerConfigPath, "fixture-effective-unit");
			writeFileSync(nativeConfigPath, nativeConfig);
			resetDesiredConfiguration();
		};
		resetConfiguration();
		if (modeName === "hermes") {
			const runPath = runtimeRunConfigPath("hermes", paths, "dashboard");
			mkdirSync(dirname(runPath), { recursive: true });
			resetDesiredConfiguration = () =>
				writeFileSync(
					runPath,
					JSON.stringify({
						schemaVersion: "clawdi.runtimeRunConfig.v1",
						runtime: "hermes",
						service: "dashboard",
						enabled: true,
						generatedAt: "2026-09-29T00:00:00Z",
						generation: 1,
						instanceId: "fixture",
						command: "hermes",
						commandPath: null,
						appRoot: null,
					}),
				);
			resetDesiredConfiguration();
		}
		const systemctl = join(paths.userHome, "systemctl");
		writeFileSync(
			systemctl,
			`#!/bin/sh
[ "$1" = --user ] && shift
if [ "$1" = cat ]; then cat '${managerConfigPath}'; exit 0; fi
printf 'ActiveState=active\nSubState=running\nLoadState=loaded\nNeedDaemonReload=no\nJob=\nInvocationID='
cat '${invocationPath}'
printf '\n'
`,
			{ mode: 0o700 },
		);
		process.env.CLAWDI_SYSTEMCTL_PATH = systemctl;
		const applied = readRuntimeAppliedState(paths);
		const fingerprint = readSystemdComponentFingerprint(paths, "user", unit);
		if (!applied || !fingerprint) throw new Error("Expected service fixture");
		applied.activated = { [unit]: fingerprint };
		writeRuntimeAppliedState(applied, paths);
		const identityForFetch = runtimeAppliedApplyIdentity(applied);
		if (!identityForFetch) throw new Error("Expected apply identity");
		const transportEvent = runtimeWatchEventForOutcome(
			{
				kind: "load_failed",
				failure: {
					mode: "repair",
					stage: "network",
					errors: ["could not fetch runtime manifest: fetch failed"],
					failureKind: "transport",
					requestedApplyIdentity: identityForFetch,
				},
			},
			paths,
		);
		if (!transportEvent) throw new Error("Expected watch event");
		writeRuntimeWatchStatus(transportEvent, paths);
		const manager = readComponentServiceState(paths, "user", unit);
		// Seed the whole-file Webapp revision persisted by CLI 0.16.35.
		const config =
			modeName === "webapp"
				? runtimeContentSha256([fingerprint, nativeConfig])
				: componentConfigurationRevision(component, paths, fingerprint, unit);
		if (!manager || !config) throw new Error("Expected bound component fixture");
		writeFileSync(
			join(dirname(paths.appliedState), "component-activations.json"),
			JSON.stringify({
				schemaVersion: 1,
				appliedStateRevision: runtimeContentSha256(applied),
				entries: [
					{
						component,
						invocationId: manager.invocationId,
						configRevision: runtimeContentSha256([config, manager.configurationRevision]),
						accessRevision: "b".repeat(64),
					},
				],
			}),
		);
		let requests = 0;
		let gatewayState = "running";
		let authRequired = true;
		let loginPage = "<!doctype html><html></html>";
		let releaseTimedOutRequest: (() => void) | undefined;
		let mode:
			| "healthy"
			| "http-failure"
			| "invalid-json"
			| "boot-change"
			| "timeout"
			| "restart"
			| "native-config"
			| "desired-config"
			| "unit-config" = "healthy";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/login" || path === "/") return new Response(loginPage);
				if (path !== "/api/status" && path !== "/readyz")
					return new Response(null, { status: 404 });
				requests++;
				// A second independent probe would succeed and contradict the first.
				if (requests === 1) {
					if (mode === "http-failure") return new Response("unavailable", { status: 503 });
					if (mode === "invalid-json") return new Response("not JSON");
					if (mode === "boot-change")
						writeRuntimeBootStatus({ ...originalBoot, bootId: "changed-boot" }, paths);
					if (mode === "timeout")
						await new Promise<void>((resolve) => {
							releaseTimedOutRequest = resolve;
						});
					if (mode === "restart") writeFileSync(invocationPath, "c".repeat(32));
					if (mode === "native-config")
						writeFileSync(nativeConfigPath, `${nativeConfig}\n# changed\n`);
					if (mode === "unit-config") writeFileSync(managerConfigPath, "changed-effective-unit");
					if (mode === "desired-config")
						writeFileSync(runtimeRunConfigPath("hermes", paths, "dashboard"), "{}");
				}
				return Response.json(
					runtime === "hermes"
						? {
								gateway_running: true,
								gateway_state: gatewayState,
								auth_required: authRequired,
								auth_providers: ["self-hosted"],
							}
						: { ready: true },
				);
			},
		});
		const restoreReadinessPort = routeRuntimeReadinessPort(
			paths.userHome,
			runtime === "hermes" ? 9119 : 18789,
			server.port,
		);
		try {
			if (runtime === "hermes") {
				const uiStatus = async (yaml: string) => {
					writeFileSync(nativeConfigPath, yaml);
					const observed = await readHostedRuntimeObserved(paths, { includeComponents: true });
					return observed?.components?.entries[0]?.status;
				};
				if (modeName === "webapp") {
					expect(await uiStatus(nativeConfig)).toBe("unknown");
					const load = hostedHermesDashboardCapabilityLoad(paths.userHome);
					load.manifest.runtimes.hermes.services = {};
					load.manifest.runtimes.hermes.webapp = { host: "0.0.0.0", port: 9119 };
					persistComponentActivations(load, paths, () => manager);
					expect(await uiStatus(nativeConfig)).toBe("ok");
					expect(await uiStatus("webapp: [")).toBe("unknown");
					expect(await uiStatus("webapp: {enabled: true}")).toBe("unknown");

					gatewayState = "starting";
					writeFileSync(nativeConfigPath, `${nativeConfig}telegram: {enabled: true}\n`);
					writeFileSync(
						join(paths.userHome, ".hermes/gateway_state.json"),
						JSON.stringify({
							gateway_state: gatewayState,
							pid: 101,
							platforms: { telegram: { state: "connecting" } },
						}),
					);
					const starting = await readHostedRuntimeObserved(paths, {
						includeComponents: true,
						includeIntegrations: true,
					});
					expect(starting?.components?.entries[0]?.status).toBe("ok");
					expect(starting?.systemd?.units.find((entry) => entry.name === unit)?.status).toBe(
						"unknown",
					);
					expect(starting?.integrations?.entries[0]?.integration).toBe("telegram");
					gatewayState = "running";
					authRequired = false;
					expect(await uiStatus(nativeConfig)).toBe("unknown");
					authRequired = true;
					loginPage = "unavailable";
					expect(await uiStatus(nativeConfig)).toBe("unknown");
					loginPage = "<html></html>";
					for (const state of ["draining", "stopping", "stopped"]) {
						gatewayState = state;
						expect(await uiStatus(nativeConfig)).toBe("unknown");
					}
					gatewayState = "running";
				}
				const reordered = nativeConfig.replace(
					"enabled: true, port: 9119",
					"port: 9119, enabled: true",
				);
				expect(await uiStatus(`${reordered}  theme: dark\nmodel: other\n`)).toBe("ok");
				for (const changed of [
					nativeConfig.replace("9119", "9120"),
					nativeConfig.replace("fixture", "another-client"),
					nativeConfig.replace("127.0.0.1", "127.0.0.2"),
					`${nativeConfig}  public_url: https://unexpected.example\n`,
				]) {
					expect(await uiStatus(changed)).toBe(modeName === "webapp" ? "unknown" : "ok");
				}
			}
			for (const nextMode of [
				"healthy",
				"http-failure",
				"invalid-json",
				"timeout",
				"restart",
				"native-config",
				"unit-config",
				...(modeName === "hermes" ? ["desired-config" as const] : []),
				"healthy",
			] as const) {
				resetConfiguration();
				mode = nextMode;
				requests = 0;
				const observed = await readHostedRuntimeObserved(paths, { includeComponents: true });
				releaseTimedOutRequest?.();
				releaseTimedOutRequest = undefined;
				expect(requests).toBe(1);
				const expected =
					mode === "healthy" || (mode === "native-config" && modeName === "webapp")
						? "ok"
						: "unknown";
				expect({ mode, status: observed?.status }).toEqual({ mode, status: expected });
				expect(observed?.systemd?.units.find((entry) => entry.name === unit)?.status).toBe(
					expected,
				);
				expect(observed?.components?.entries[0]?.status).toBe(expected);
			}
			resetConfiguration();
			mode = "boot-change";
			requests = 0;
			expect(await readHostedRuntimeObserved(paths, { includeComponents: true })).toBeNull();
			expect(requests).toBe(1);
		} finally {
			releaseTimedOutRequest?.();
			await server.stop(true);
			restoreReadinessPort();
		}
	},
);

test("unknown component evidence downgrades healthy aggregate without replacing a definite error", async () => {
	const paths = healthyAppliedRuntimePaths();
	const applied = readRuntimeAppliedState(paths);
	if (!applied) throw new Error("Expected applied fixture");
	applied.etag = `"sha256:${applied.sourceRevision}"`;
	writeRuntimeAppliedState(applied, paths);
	writeFileSync(
		join(dirname(paths.appliedState), "component-activations.json"),
		JSON.stringify({
			schemaVersion: 1,
			appliedStateRevision: runtimeContentSha256(applied),
			entries: [
				{
					component: "files",
					configRevision: "a".repeat(64),
					accessRevision: "b".repeat(64),
					invocationId: "c".repeat(32),
				},
			],
		}),
	);
	expect(await readHostedRuntimeObserved(paths)).not.toHaveProperty("components");
	const unavailable = await readHostedRuntimeObserved(paths, { includeComponents: true });
	expect(unavailable?.components?.entries[0]?.status).toBe("unknown");
	expect(unavailable?.status).toBe("unknown");
	const companion = new HostedRuntimeHeartbeatSession({
		environmentId: "fixture-component",
		paths,
	});
	expect((await companion.nextEvent())?.event.components?.entries[0]?.status).toBe("unknown");
	writeFileSync(
		paths.runtimeWatchStatus,
		JSON.stringify({ event: { status: "error", error: "required apply failed" } }),
	);
	expect((await readHostedRuntimeObserved(paths, { includeComponents: true }))?.status).toBe(
		"error",
	);
});
