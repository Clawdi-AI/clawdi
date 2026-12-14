import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { emit, wantsJson } from "../lib/command-output";
import { getCliVersion } from "../lib/version";
import {
	type RuntimeAppliedContentIdentity,
	readRuntimeAppliedState,
	runtimeAppliedApplyIdentity,
	runtimeAppliedStateSchema,
	runtimeContentSha256,
	runtimeMcpConflicts,
	runtimeProviderConflicts,
	runtimeServiceWithdrawals,
	writeRuntimeAppliedState,
} from "../runtime/applied-state";
import {
	type RuntimeApplyContext,
	type RuntimeApplyIdentity,
	readRuntimeApplyContext,
	resolveRuntimeApplyGeneration,
	runtimeApplyIdentitiesEqual,
} from "../runtime/apply-identity";
import { readRuntimeAuthToken } from "../runtime/auth-token";
import { applyRuntimeBundleChannelsToManifestLoad } from "../runtime/channels";
import {
	applyRuntimeCliDesiredState,
	completePendingRuntimeCliUpgrade,
	type RuntimeCliReconciliationResult,
	type RuntimeCliRollbackResult,
	type RuntimeCliUpdateResult,
	reconcilePendingRuntimeCliUpgrade,
	rollbackPendingRuntimeCliUpgrade,
} from "../runtime/cli-update";
import { persistComponentActivations } from "../runtime/component-observation";
import { withRuntimeConvergeLockAsync } from "../runtime/converge-lock";
import {
	adoptableWarmEgress,
	consumeWarmEgress,
	egressSnapshotEnabled,
	waitForEgressSnapshot,
} from "../runtime/egress-snapshot";
import { readHostPolicy } from "../runtime/host-policy";
import { failedHostedAgentPluginsObservation } from "../runtime/hosted-agent-plugin-observation";
import {
	cleanupHostedAgentPluginTransientArchives,
	gcHostedAgentPluginArchives,
	type PreparedHostedAgentPlugins,
	prepareHostedAgentPluginPackages,
	readHostedAgentPluginReceipt,
} from "../runtime/hosted-agent-plugin-package";
import type { HostedAgentPluginCommandRunner } from "../runtime/hosted-agent-plugin-runtime";
import { resolveHostedOpenClawWorkspace } from "../runtime/hosted-openclaw-context";
import {
	assertHostedRuntimeContract,
	type HostedRuntimeContractOptions,
} from "../runtime/hosted-runtime-contract";
import type { HostedSkillEvidence } from "../runtime/hosted-skill-evidence";
import {
	gcHostedSkillArchives,
	type PreparedHostedSkill,
	prepareHostedSkillArchives,
} from "../runtime/hosted-sourced-skill-archive";
import {
	cacheRuntimeLastGoodManifest,
	convergeRuntimeManifest,
	loadRuntimeManifest,
	type RuntimePrivateAppliedAuthority,
	type RuntimeResourcePreparationFailures,
	runtimeRecoverableSecretValues,
} from "../runtime/manifest";
import { runtimeConvergenceWithoutApply, runtimeWorkspaceRoot } from "../runtime/manifest-planning";
import {
	loadCommittedRuntimeManifest,
	loadRemoteRuntimeManifest,
	migrateCommittedRuntimeSnapshot,
	pruneRuntimeSnapshots,
	type RuntimeManifestCliPreparation,
	type RuntimeManifestFailure,
	type RuntimeManifestLoad,
	runtimeSnapshotPath,
} from "../runtime/manifest-source";
import { readComponentServiceState } from "../runtime/observed";
import {
	adoptableWarmOpenClawGatewayUnits,
	consumeWarmOpenClawGateway,
	openClawHotApplyEnabled,
} from "../runtime/openclaw-warm-gateway";
import { detectRuntimeMode, getRuntimePaths, type RuntimePaths } from "../runtime/paths";
import { profileRuntimeStepAsync } from "../runtime/profile";
import { captureRuntimeRunConfigs } from "../runtime/run-config";
import { runtimeStorageError } from "../runtime/runtime-storage-error";
import {
	buildRuntimeBootStatus,
	ensureRuntimeStateDirs,
	hostPolicySummary,
	type RuntimeBootStage,
	type RuntimeBootStatus,
	runtimeWatchAllowsTransportDiagnostic,
	writeRuntimeBootStatus,
	writeRuntimeWatchStatus,
} from "../runtime/state";
import { clearSystemdActivationJournal } from "../runtime/systemd-activation-journal";
import {
	applySystemdRuntimeUpdate,
	assertRuntimeUserCanRead,
	assertSystemdRuntimeIdle,
	beginFirstApplyEgress,
	RUNTIME_SIDECAR_SYSTEM_UNIT,
	readSystemdUnitSnapshot,
	SystemdReobservationRequiredError,
	withoutStaleSystemdUnits,
} from "../runtime/systemd-transaction";
import { syncRuntimeVaultFiles } from "../runtime/vault-files";
import { log, toErrorMessage } from "../serve/log";
import { consumeSse } from "../serve/sse-client";

interface RuntimeInitOptions {
	nonInteractive?: boolean;
	json?: boolean;
	applyContext?: RuntimeApplyContext;
	hostedRuntimeContract?: HostedRuntimeContractOptions;
}

interface RuntimeWatchOptions {
	intervalMs?: number | string;
	selfHealMs?: number | string;
	once?: boolean;
	json?: boolean;
	abort?: AbortSignal;
	notifications?: boolean;
	notificationConsumer?: typeof consumeSse;
	applyContext?: RuntimeApplyContext;
	hostedRuntimeContract?: HostedRuntimeContractOptions;
}

// The image bootstrap is a RemainAfterExit oneshot with Restart=on-failure.
// A dedicated temporary-failure exit makes it start the newly activated CLI;
// runtime watch instead exits cleanly because its unit uses Restart=always.
const RUNTIME_INIT_CLI_HANDOFF_EXIT_CODE = 75;
const ACTIVE_CLI_VERSION = getCliVersion();
const RUNTIME_WATCH_INTERVAL_MS = 15_000;
const RUNTIME_WATCH_SELF_HEAL_MS = 300_000;
const RUNTIME_WATCH_INITIAL_BACKOFF_MS = 60_000;
const RUNTIME_WATCH_MAX_BACKOFF_MS = 300_000;

export function runtimeWatchPollDelayMs(
	intervalMs: number,
	random: () => number = Math.random,
): number {
	const offset = (random() - 0.5) * intervalMs;
	return Math.round(intervalMs + offset);
}

type RuntimeApplyResult =
	| RuntimeApplyConvergedResult
	| RuntimeApplyDeferredResult
	| RuntimeApplyCliHandoffResult
	| RuntimeApplyCliUpdateFailedResult;

interface RuntimeApplyConvergedResult {
	kind: "converged";
	convergence: ReturnType<typeof convergeRuntimeManifest>;
	cliUpdate: RuntimeCliUpdateResult;
	systemdApply: Omit<ReturnType<typeof applySystemdRuntimeUpdate>, "activated">;
}

interface RuntimeApplyDeferredResult {
	kind: "deferred";
	reason: NonNullable<RuntimeApplyConvergedResult["convergence"]["deferredReason"]>;
	convergence: RuntimeApplyConvergedResult["convergence"];
	cliUpdate: RuntimeCliUpdateResult;
}

interface RuntimeApplyCliHandoffResult {
	kind: "cli_handoff";
	cliUpdate: RuntimeCliUpdateResult;
}

interface RuntimeApplyCliUpdateFailedResult {
	kind: "cli_update_failed";
	cliUpdate: RuntimeCliUpdateResult;
}

interface RuntimeApplyOptions {
	retainedRunConfigs?: ReadonlyMap<string, string>;
	authorityCommit?: (
		convergence: ReturnType<typeof convergeRuntimeManifest>,
		authority: RuntimePrivateAppliedAuthority,
	) => void;
	continueOnCliUpdateError?: boolean;
	recoverFailedSystemdUnits?: boolean;
	requireSystemdApplied?: boolean;
	preparedCliUpdate?: RuntimeCliUpdateResult;
	preparedHostedSourcedSkills?: ReadonlyMap<string, PreparedHostedSkill>;
	preparedHostedAgentPlugins?: PreparedHostedAgentPlugins | null;
	hostedAgentPluginCommandRunner?: HostedAgentPluginCommandRunner;
	hostedRuntimeContract?: HostedRuntimeContractOptions;
	refreshCachedRuntimeProbes?: boolean;
}

export type RuntimeManifestApplyOptions = Omit<
	RuntimeApplyOptions,
	"authorityCommit" | "preparedCliUpdate" | "requireSystemdApplied" | "retainedRunConfigs"
>;

interface RuntimeWatchFailureBackoff {
	backoffMs: number;
	etag: string | null;
	nextRetryAt: number;
}

interface RuntimeWatchTickOptions {
	forceRefresh: boolean;
	recoverFailedSystemdUnits?: boolean;
	failureBackoff?: RuntimeWatchFailureBackoff;
	now: number;
	applyContext?: RuntimeApplyContext;
	hostedRuntimeContract?: HostedRuntimeContractOptions;
}

type ConvergeLoadResult =
	| { kind: "ready"; load: RuntimeManifestLoad }
	| { kind: "cli_preparation"; preparation: RuntimeManifestCliPreparation }
	| {
			kind: "not_modified";
			sourcePath: string;
			etag: string | null;
			applied: NonNullable<ReturnType<typeof readRuntimeAppliedState>>;
	  }
	| { kind: "failed"; failure: RuntimeManifestFailure }
	| { kind: "error"; error: string; etag?: string }
	| { kind: "idle" };

type ConvergeOutcome =
	| { kind: "idle" }
	| { kind: "cli_preparation"; preparation: RuntimeManifestCliPreparation }
	| { kind: "reconciliation_error"; error: string }
	| {
			kind: "cli_handoff";
			detail:
				| { kind: "reconciliation"; reconciliation: RuntimeCliReconciliationResult }
				| { kind: "update"; load: RuntimeManifestLoad; cliUpdate: RuntimeCliUpdateResult };
	  }
	| {
			kind: "load_failed";
			failure: RuntimeManifestFailure;
			cliRollback?: RuntimeCliRollbackResult;
			selfReexec?: boolean;
	  }
	| ({ kind: "not_modified"; selfReexec: boolean } & Extract<
			ConvergeLoadResult,
			{ kind: "not_modified" }
	  >)
	| {
			kind: "apply_error";
			error: string;
			errors?: string[];
			load?: RuntimeManifestLoad;
			etag?: string;
			cliRollback?: RuntimeCliRollbackResult;
			selfReexec?: boolean;
	  }
	| { kind: "cli_update_failed"; load: RuntimeManifestLoad; cliUpdate: RuntimeCliUpdateResult }
	| {
			kind: "deferred";
			load: RuntimeManifestLoad;
			reason: RuntimeApplyDeferredResult["reason"];
			convergence: RuntimeApplyDeferredResult["convergence"];
	  }
	| {
			kind: "converged";
			load: RuntimeManifestLoad;
			convergence: RuntimeApplyConvergedResult["convergence"];
			cliUpdate: RuntimeCliUpdateResult;
			systemdApply: RuntimeApplyConvergedResult["systemdApply"];
			runtimeErrors: string[];
			resourceProjectionErrors: string[];
			cliRollback: RuntimeCliRollbackResult | null;
			cliRollbackErrors: string[];
			selfReexec: boolean;
	  };

type ConvergePolicy = RuntimeManifestApplyOptions & {
	requireAppliedAuthority?: boolean;
};

type RuntimeWatchEventPayload = {
	cliUpdate?: RuntimeCliUpdateResult;
	etag?: string | null;
	selfReexec?: boolean;
	stage?: RuntimeBootStage | "cli-update" | "watch";
} & (
	| { status: "applied"; generation: number }
	| { status: "not_modified" }
	| { status: "cli_handoff"; stage: "cli-update"; selfReexec: true }
	| {
			status: "error";
			stage: RuntimeBootStage | "cli-update" | "watch";
			errors: string[];
			error: string | undefined;
	  }
);

function cacheRuntimeSourceManifest(load: RuntimeManifestLoad, paths: RuntimePaths): string | null {
	if (load.sourceBundle === undefined) return null;
	return cacheRuntimeLastGoodManifest(load.sourceBundle, paths, load.secretValues, load.manifest);
}

export function runtimeAppliedContentIdentity(
	load: RuntimeManifestLoad,
): RuntimeAppliedContentIdentity {
	return {
		sourcePath: load.sourcePath,
		sha256: runtimeContentSha256({
			manifest: load.sourceBundle ?? load.manifest,
			secretValues: runtimeRecoverableSecretValues(load.manifest, load.secretValues),
		}),
	};
}

// This revision may be surfaced through status/observation fallback fields.
// Keep secret-dependent recoverability verification in the root-only applied state.
export function runtimePublicContentRevision(load: RuntimeManifestLoad): string {
	return runtimeContentSha256({ manifest: load.manifest });
}

// Public boot/watch files must not expose the secret-dependent snapshot SHA.
// Root-only verification and applied provenance retain the actual selected path.
export function runtimePublicSourcePath(load: RuntimeManifestLoad, paths: RuntimePaths): string {
	return paths.mode === "hosted" &&
		load.source === "last-good-cache" &&
		load.sourcePath === runtimeSnapshotPath(paths, runtimeAppliedContentIdentity(load).sha256)
		? paths.manifestLastGood
		: load.sourcePath;
}

function runtimeAppliedStatus(paths: RuntimePaths): {
	activeGeneration: number | null;
	instanceId: string | null;
} {
	const applied = readRuntimeAppliedState(paths);
	return {
		activeGeneration: applied?.generation ?? null,
		instanceId: applied?.instanceId ?? null,
	};
}

export function commitRuntimeAppliedState(input: {
	skillEvidence?: HostedSkillEvidence[];
	load: RuntimeManifestLoad;
	paths: RuntimePaths;
	etag: string;
	sourceRevision: string;
	convergence: ReturnType<typeof convergeRuntimeManifest>;
	applyIdentity: RuntimeApplyIdentity | null;
	activated?: Record<string, string>;
	officialServiceCommandRevisions?: Record<string, string>;
}): void {
	if (
		input.applyIdentity &&
		input.applyIdentity.generation !== resolveRuntimeApplyGeneration(input.convergence.manifest)
	) {
		throw new Error(
			`runtime apply identity generation ${input.applyIdentity.generation} does not match resolved manifest apply generation ${resolveRuntimeApplyGeneration(input.convergence.manifest)}`,
		);
	}
	// The apply identity names the Hosted control-plane snapshot; `etag` names
	// the independently rendered runtime bundle. Persist both authorities.
	const providerIds = runtimeSourceProviderIds(input.load.manifest);
	const providerConflicts = runtimeProviderConflicts(input.convergence.providerConflicts ?? []);
	const mcpConflicts = runtimeMcpConflicts(input.convergence.mcpConflicts ?? []);
	const serviceWithdrawals = runtimeServiceWithdrawals(input.convergence.serviceWithdrawals ?? []);
	const applied = runtimeAppliedStateSchema.parse({
		schemaVersion: "clawdi.runtimeAppliedState.v2",
		appliedAt: new Date().toISOString(),
		instanceId: input.convergence.manifest.instanceId,
		etag: input.etag,
		sourceRevision: input.sourceRevision,
		generation: input.convergence.manifest.generation,
		...(input.convergence.manifest.applyGeneration === undefined
			? {}
			: { applyGeneration: input.convergence.manifest.applyGeneration }),
		...(input.applyIdentity
			? {
					manifestETag: input.applyIdentity.manifestETag,
					applyReceiptId: input.applyIdentity.applyReceiptId,
					bootNonce: input.applyIdentity.bootNonce,
				}
			: {}),
		contentIdentity: runtimeAppliedContentIdentity(input.load),
		activated: input.activated ?? {},
		officialServiceCommandRevisions: input.officialServiceCommandRevisions ?? {},
		providerIds,
		projectedProviderIds: input.convergence.projectedProviderIds,
		...(input.skillEvidence ? { skillEvidence: input.skillEvidence } : {}),
		nativeCredentialProviderIds: input.convergence.nativeCredentialProviderIds,
		...(providerConflicts.length > 0 ? { providerConflicts } : {}),
		...(mcpConflicts.length > 0 ? { mcpConflicts } : {}),
		...(serviceWithdrawals.length > 0 ? { serviceWithdrawals } : {}),
	});
	if (input.load.manifest.recovery.cacheManifest !== false) {
		input.convergence.outputs.manifestLastGood = cacheRuntimeSourceManifest(
			input.load,
			input.paths,
		);
	}
	input.convergence.outputs.appliedState = writeRuntimeAppliedState(applied, input.paths);
	if (input.load.manifest.recovery.cacheManifest === false) {
		input.convergence.outputs.manifestLastGood = cacheRuntimeSourceManifest(
			input.load,
			input.paths,
		);
	} else {
		pruneRuntimeSnapshots(input.paths, [runtimeAppliedContentIdentity(input.load).sha256]);
	}
	persistComponentActivations(input.load, input.paths, (scope, unit) =>
		readComponentServiceState(input.paths, scope, unit),
	);
}

function runtimeSourceProviderIds(manifest: RuntimeManifestLoad["manifest"]): string[] {
	const selectedRuntime = manifest.runtime;
	if (!selectedRuntime) return [];
	return [...new Set(manifest.runtimes[selectedRuntime]?.provider_ids ?? [])].sort();
}

function parsePositiveMs(
	value: number | string | undefined,
	fallback: number,
	name: string,
): number {
	if (value === undefined) return fallback;
	const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${name} must be a positive integer number of milliseconds`);
	}
	return parsed;
}

interface RuntimeWatchWakeSignal {
	signal: () => void;
	wait: (ms: number, abort?: AbortSignal) => Promise<"notification" | "poll" | "aborted">;
}

function createRuntimeWatchWakeSignal(): RuntimeWatchWakeSignal {
	let queued = false;
	let wake: (() => void) | null = null;
	return {
		signal: () => {
			queued = true;
			wake?.();
		},
		wait: async (ms, abort) => {
			if (abort?.aborted) return "aborted";
			if (queued) {
				queued = false;
				return "notification";
			}
			return new Promise((resolveWait) => {
				let settled = false;
				const finish = (reason: "notification" | "poll" | "aborted") => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					abort?.removeEventListener("abort", onAbort);
					wake = null;
					if (reason === "notification") queued = false;
					resolveWait(reason);
				};
				const timer = setTimeout(() => finish("poll"), ms);
				const onAbort = () => finish("aborted");
				wake = () => finish("notification");
				abort?.addEventListener("abort", onAbort, { once: true });
			});
		},
	};
}

interface RuntimeWatchNotificationConfig {
	apiUrl: string;
	apiKey: string;
	environmentId: string;
}

interface RuntimeWatchNotificationSubscription {
	config: RuntimeWatchNotificationConfig;
	abort: AbortController;
	task: Promise<void>;
	settled: boolean;
}

function sameRuntimeWatchNotificationConfig(
	left: RuntimeWatchNotificationConfig,
	right: RuntimeWatchNotificationConfig,
): boolean {
	return (
		left.apiUrl === right.apiUrl &&
		left.apiKey === right.apiKey &&
		left.environmentId === right.environmentId
	);
}

function readRuntimeWatchNotificationConfig(
	paths: ReturnType<typeof getRuntimePaths>,
): RuntimeWatchNotificationConfig | null {
	const apiKey = readRuntimeAuthToken(paths);
	if (!apiKey) return null;
	try {
		const parsed = loadCommittedRuntimeManifest(paths);
		if (!("manifest" in parsed)) return null;
		return {
			apiUrl: parsed.manifest.controlPlane.apiUrl,
			apiKey,
			environmentId: parsed.manifest.environmentId,
		};
	} catch {
		return null;
	}
}

function ensureRuntimeWatchNotificationSubscription(
	current: RuntimeWatchNotificationSubscription | null,
	paths: ReturnType<typeof getRuntimePaths>,
	wakeSignal: RuntimeWatchWakeSignal,
	opts: RuntimeWatchOptions,
): RuntimeWatchNotificationSubscription | null {
	if (opts.once || opts.notifications === false) return current;
	const config = readRuntimeWatchNotificationConfig(paths);
	if (!config) {
		current?.abort.abort();
		return null;
	}
	if (current && !current.settled && sameRuntimeWatchNotificationConfig(current.config, config)) {
		return current;
	}
	current?.abort.abort();
	const abort = new AbortController();
	const consumer = opts.notificationConsumer ?? consumeSse;
	const subscription: RuntimeWatchNotificationSubscription = {
		config,
		abort,
		task: Promise.resolve(),
		settled: false,
	};
	let lastVaultWakeAt = 0;
	let vaultWakeTimer: ReturnType<typeof setTimeout> | null = null;
	const wakeVaults = () => {
		vaultWakeTimer = null;
		lastVaultWakeAt = Date.now();
		wakeSignal.signal();
	};
	abort.signal.addEventListener(
		"abort",
		() => {
			if (vaultWakeTimer) clearTimeout(vaultWakeTimer);
		},
		{ once: true },
	);
	subscription.task = consumer({
		apiUrl: config.apiUrl,
		apiKey: config.apiKey,
		abort: abort.signal,
		onEvent: (event) => {
			if (
				(event.type === "runtime_manifest_changed" || event.type === "runtime_vaults_changed") &&
				event.environment_id === config.environmentId
			) {
				if (event.type === "runtime_manifest_changed") wakeSignal.signal();
				else if (vaultWakeTimer === null) {
					const delay = Math.max(0, 250 - (Date.now() - lastVaultWakeAt));
					if (delay === 0) wakeVaults();
					else vaultWakeTimer = setTimeout(wakeVaults, delay);
				}
			}
		},
		// Runtime-watch keeps ETag polling alive after auth failure. The settled
		// subscription becomes eligible for replacement on the next watch pass.
		onAuthFailure: () => {},
	}).finally(() => {
		subscription.settled = true;
	});
	void subscription.task.catch(() => {
		// The shared SSE consumer already handles transient reconnects. An
		// unexpected terminal failure must not take down the polling fallback.
	});
	return subscription;
}

function runtimeWatchEvent<T extends RuntimeWatchEventPayload>(
	payload: T,
): { schemaVersion: "clawdi.runtimeWatchEvent.v1" } & T {
	return { schemaVersion: "clawdi.runtimeWatchEvent.v1", ...payload };
}

type RuntimeWatchEvent = ReturnType<typeof runtimeWatchEvent>;

function runtimeWatchError<T extends object>(
	stage: Extract<RuntimeWatchEventPayload, { status: "error" }>["stage"],
	errors: string[],
	detail?: T,
): RuntimeWatchEvent {
	return runtimeWatchEvent({ ...detail, status: "error", stage, errors, error: errors[0] });
}

const NO_SYSTEMD_APPLY = {
	applied: false,
	systemUnitsChanged: [],
	userUnitsChanged: [],
} as const;

function emitRuntimeWatchEvent(event: RuntimeWatchEvent, json: boolean | undefined): void {
	if (json) {
		emit(event);
		return;
	}
	if (event.status === "applied") {
		console.log(`runtime watch applied generation ${event.generation ?? "unknown"}`);
		return;
	}
	if (event.status === "cli_handoff") {
		console.log("runtime watch handed off to the managed CLI");
		return;
	}
	if (event.status === "error") {
		console.error(`runtime watch error: ${event.error ?? event.errors?.[0] ?? "unknown error"}`);
	}
}

function emitRuntimeInitStatus(input: {
	opts: RuntimeInitOptions;
	paths: RuntimePaths;
	status: Parameters<typeof buildRuntimeBootStatus>[0];
	persist?: boolean;
	jsonExtras?: Record<string, unknown>;
	render?: (status: RuntimeBootStatus) => void;
}): void {
	const status = buildRuntimeBootStatus(input.status, input.paths);
	if (input.persist !== false) writeRuntimeBootStatus(status, input.paths);
	if (wantsJson(input.opts)) {
		emit(input.jsonExtras ? { ...status, ...input.jsonExtras } : status);
	} else {
		input.render?.(status);
	}
	process.exitCode = status.exitCode;
}

function renderRuntimeInit(
	paths: RuntimePaths,
	message: string,
	color: (value: string) => string,
): (status: RuntimeBootStatus) => void {
	return (status) => {
		const output = status.exitCode === 0 ? console.log : console.error;
		output(chalk.bold("clawdi runtime init"));
		output(color(`  ${message}`));
		output(chalk.gray(`  status: ${paths.bootStatus}`));
	};
}

function emitRuntimeInitRepair(
	input: Pick<RuntimeBootStatus, "bootId" | "stage" | "runtimeMode" | "errors" | "exitCode"> & {
		opts: RuntimeInitOptions;
		paths: RuntimePaths;
		persist?: boolean;
		render?: (status: RuntimeBootStatus) => void;
		active?: ReturnType<typeof runtimeAppliedStatus>;
		rejectedGeneration?: number | null;
		manifestLoad?: RuntimeManifestLoad;
		jsonExtras?: Record<string, unknown>;
	},
): void {
	const {
		opts,
		paths,
		persist,
		render,
		active,
		rejectedGeneration,
		manifestLoad,
		jsonExtras,
		...repair
	} = input;
	emitRuntimeInitStatus({
		opts,
		paths,
		status: {
			...repair,
			mode: "repair",
			status: "error",
			activeGeneration: active?.activeGeneration ?? null,
			...(rejectedGeneration === undefined ? {} : { rejectedGeneration }),
			...(active ? { instanceId: active.instanceId } : {}),
			enabledRuntimes: [],
			error: repair.errors[0],
			datasource: "RuntimeSource",
			hostPolicy: hostPolicySummary(readHostPolicy(paths.hostPolicy)),
			...(manifestLoad
				? {
						manifestSource: {
							type: manifestLoad.source,
							path: manifestLoad.sourcePath,
							offline: manifestLoad.offline,
						},
					}
				: {}),
		},
		persist,
		render,
		jsonExtras,
	});
}

function finishRuntimeInitCliHandoff(input: {
	opts: RuntimeInitOptions;
	paths: ReturnType<typeof getRuntimePaths>;
	mode: "hosted";
	bootId: string;
	hostPolicy: ReturnType<typeof readHostPolicy>;
	manifestLoad?: RuntimeManifestLoad;
	detail:
		| { cliUpdate: RuntimeCliUpdateResult }
		| { reconciliation: RuntimeCliReconciliationResult };
}): void {
	const applied = runtimeAppliedStatus(input.paths);
	emitRuntimeInitStatus({
		opts: input.opts,
		paths: input.paths,
		status: {
			mode: input.manifestLoad?.offline ? "degraded-offline" : "normal",
			status: "ok",
			stage: "config",
			bootId: input.bootId,
			runtimeMode: input.mode,
			activeGeneration: applied.activeGeneration,
			rejectedGeneration: null,
			instanceId: applied.instanceId,
			enabledRuntimes: [],
			errors: [],
			exitCode: RUNTIME_INIT_CLI_HANDOFF_EXIT_CODE,
			datasource: "RuntimeSource",
			hostPolicy: hostPolicySummary(input.hostPolicy),
			...(input.manifestLoad
				? {
						manifestSource: {
							type: input.manifestLoad.source,
							path: input.manifestLoad.sourcePath,
							offline: input.manifestLoad.offline,
						},
					}
				: {}),
		},
		jsonExtras: {
			handoff: "cli_reexec",
			...input.detail,
			selfReexec: true,
		},
		render: renderRuntimeInit(
			input.paths,
			"CLI activated; restarting under the managed binary",
			chalk.green,
		),
	});
}

export function runtimeInit(opts: RuntimeInitOptions = {}) {
	return profileRuntimeStepAsync("runtime.init", () => runtimeInitImpl(opts));
}

async function runtimeInitImpl(opts: RuntimeInitOptions) {
	const paths = getRuntimePaths();
	const mode = detectRuntimeMode();
	const bootId = randomUUID();

	if (mode !== "hosted") {
		emitRuntimeInitRepair({
			opts,
			paths,
			bootId,
			runtimeMode: mode,
			stage: "detect",
			exitCode: 2,
			errors: [
				"runtime init requires CLAWDI_RUNTIME_MODE=hosted explicitly; host policy files do not select runtime mode",
			],
			persist: false,
			render: () =>
				console.error(chalk.red("runtime init is only available in hosted runtime mode.")),
		});
		return;
	}
	let applyContext: RuntimeApplyContext;
	try {
		applyContext = opts.applyContext ?? readRuntimeApplyContext();
		assertHostedRuntimeContract(paths, applyContext, {
			...opts.hostedRuntimeContract,
			platformRoots: "deferred",
		});
	} catch (error) {
		const message = toErrorMessage(error);
		emitRuntimeInitRepair({
			opts,
			paths,
			bootId,
			runtimeMode: mode,
			stage: "detect",
			exitCode: 20,
			errors: [message],
			persist: false,
			render: () => console.error(chalk.red(message)),
		});
		return;
	}
	try {
		ensureRuntimeStateDirs(paths);
	} catch (error) {
		emitRuntimeInitRepair({
			opts,
			paths,
			bootId,
			runtimeMode: mode,
			stage: "detect",
			exitCode: 20,
			errors: [`could not create runtime state directories: ${toErrorMessage(error)}`],
			persist: false,
			render: (status) => console.error(chalk.red(status.error)),
		});
		return;
	}
	return withRuntimeConvergeLockAsync(paths, () =>
		runtimeInitLocked({ ...opts, applyContext }, paths, mode, bootId),
	);
}

async function runtimeInitLocked(
	opts: RuntimeInitOptions,
	paths: ReturnType<typeof getRuntimePaths>,
	mode: "hosted",
	bootId: string,
): Promise<void> {
	const hostPolicy = readHostPolicy(paths.hostPolicy);
	const repair = (stage: RuntimeBootStage, errors: string[], exitCode = 23, prefix = ""): void =>
		emitRuntimeInitRepair({
			opts,
			paths,
			bootId,
			runtimeMode: mode,
			stage,
			exitCode,
			errors,
			render: (status) =>
				console.error((exitCode === 20 ? chalk.yellow : chalk.red)(`${prefix}${status.error}`)),
		});
	if (opts.nonInteractive !== true) {
		repair("detect", ["runtime init requires --non-interactive in hosted mode"], 20, "  repair: ");
		return;
	}

	const outcome = await convergeOnce(
		async () => {
			const loaded = await loadRuntimeManifest(paths, {
				applyContext: opts.applyContext,
				prepareCli: (policy) => prepareRuntimeCliPolicy(policy, paths),
			});
			if ("cliPreparation" in loaded)
				return { kind: "cli_preparation" as const, preparation: loaded };
			return "errors" in loaded
				? { kind: "failed" as const, failure: loaded }
				: { kind: "ready" as const, load: loaded };
		},
		paths,
		{ hostedRuntimeContract: opts.hostedRuntimeContract },
	);

	if (outcome.kind === "reconciliation_error") {
		repair("local", [outcome.error]);
		return;
	}
	if (outcome.kind === "cli_preparation") {
		const cliUpdate = outcome.preparation.cliPreparation;
		if (cliUpdate.selfReexec) {
			finishRuntimeInitCliHandoff({
				opts,
				paths,
				mode,
				bootId,
				hostPolicy,
				detail: { cliUpdate },
			});
		} else {
			repair("local", [cliUpdate.error ?? "CLI update deferred"], 23);
		}
		return;
	}
	if (outcome.kind === "cli_handoff") {
		finishRuntimeInitCliHandoff({
			opts,
			paths,
			mode,
			bootId,
			hostPolicy,
			...(outcome.detail.kind === "update" ? { manifestLoad: outcome.detail.load } : {}),
			detail:
				outcome.detail.kind === "update"
					? { cliUpdate: outcome.detail.cliUpdate }
					: { reconciliation: outcome.detail.reconciliation },
		});
		return;
	}
	if (outcome.kind === "load_failed") {
		const { failure } = outcome;
		emitRuntimeInitStatus({
			opts,
			paths,
			status: {
				mode: failure.mode,
				status: "error",
				stage: failure.stage,
				bootId,
				runtimeMode: mode,
				activeGeneration: failure.activeGeneration ?? null,
				rejectedGeneration: failure.rejectedGeneration ?? null,
				enabledRuntimes: [],
				error: failure.errors[0],
				errors: failure.errors,
				exitCode: failure.mode === "manifest-rejected" ? 22 : 21,
				datasource: "RuntimeSource",
				hostPolicy: hostPolicySummary(hostPolicy),
			},
			render: renderRuntimeInit(paths, `${failure.mode}: ${failure.errors[0]}`, chalk.yellow),
			jsonExtras: {
				...(outcome.cliRollback ? { cliRollback: outcome.cliRollback } : {}),
				...(outcome.selfReexec ? { selfReexec: true, handoff: "cli_reexec" } : {}),
			},
		});
		return;
	}
	if (outcome.kind === "deferred") {
		const message =
			outcome.reason === "systemd_reobservation_required"
				? "Systemd job outcome is unknown; retry with fresh observation on the next poll"
				: "Hermes config changed during runtime convergence; retry on the next poll";
		const applied = runtimeAppliedStatus(paths);
		const errors = [
			...outcome.convergence.installErrors,
			...outcome.convergence.resourceProjectionErrors,
			message,
		];
		emitRuntimeInitRepair({
			opts,
			paths,
			stage: "final",
			bootId,
			runtimeMode: mode,
			errors,
			exitCode: 23,
			active: applied,
			rejectedGeneration: outcome.load.manifest.generation,
			manifestLoad: outcome.load,
			render: renderRuntimeInit(paths, `repair: ${errors[0]}`, chalk.red),
		});
		return;
	}
	if (outcome.kind === "apply_error" || outcome.kind === "cli_update_failed") {
		const message =
			outcome.kind === "apply_error"
				? outcome.error
				: (outcome.cliUpdate.error ?? "CLI update failed");
		const load = outcome.load;
		const selfReexec = outcome.kind === "apply_error" && outcome.selfReexec === true;
		const applied = runtimeAppliedStatus(paths);
		emitRuntimeInitRepair({
			opts,
			paths,
			stage: outcome.kind === "cli_update_failed" ? "config" : "final",
			bootId,
			runtimeMode: mode,
			errors: outcome.kind === "apply_error" ? (outcome.errors ?? [message]) : [message],
			exitCode: selfReexec ? RUNTIME_INIT_CLI_HANDOFF_EXIT_CODE : 23,
			active: applied,
			rejectedGeneration: load?.manifest.generation ?? null,
			...(outcome.kind === "apply_error" && load ? { manifestLoad: load } : {}),
			jsonExtras: {
				...(outcome.kind === "apply_error" && outcome.cliRollback
					? { cliRollback: outcome.cliRollback }
					: {}),
				...(selfReexec ? { selfReexec: true, handoff: "cli_reexec" } : {}),
			},
			render: renderRuntimeInit(paths, `repair: ${message}`, chalk.red),
		});
		return;
	}
	if (outcome.kind === "converged") {
		const runtimeErrors = [...outcome.runtimeErrors, ...outcome.cliRollbackErrors];
		const runtimeReady = runtimeErrors.length === 0;
		const applied = runtimeAppliedStatus(paths);
		if (
			(egressSnapshotEnabled(paths) || openClawHotApplyEnabled()) &&
			runtimeReady &&
			outcome.resourceProjectionErrors.length === 0 &&
			!outcome.selfReexec &&
			!existsSync(paths.runtimeWatchStatus)
		) {
			// Publish the actual successful initial apply before final boot status.
			// The first watcher poll can then report the same authority without a
			// null-to-healthy parent transition invalidating a full health capture.
			// Never replace an existing watcher result, especially a health failure.
			const event = runtimeWatchEventForOutcome(outcome, paths);
			if (event) {
				try {
					writeRuntimeWatchStatus(event, paths);
				} catch (error) {
					log.warn("runtime.initial_watch_status_failed", { error: toErrorMessage(error) });
				}
			}
		}
		emitRuntimeInitStatus({
			opts,
			paths,
			status: {
				mode: outcome.convergence.mode,
				status: runtimeReady ? "ok" : "error",
				stage: "final",
				bootId,
				runtimeMode: mode,
				activeGeneration: applied.activeGeneration,
				rejectedGeneration: runtimeReady ? null : outcome.convergence.manifest.generation,
				instanceId: applied.instanceId,
				enabledRuntimes: outcome.convergence.enabledRuntimes,
				error: runtimeErrors[0],
				errors: runtimeErrors,
				...(outcome.resourceProjectionErrors.length > 0
					? { resourceProjectionErrors: outcome.resourceProjectionErrors }
					: {}),
				exitCode: outcome.selfReexec ? RUNTIME_INIT_CLI_HANDOFF_EXIT_CODE : runtimeReady ? 0 : 23,
				datasource: "RuntimeSource",
				hostPolicy: hostPolicySummary(hostPolicy),
				manifestSource: {
					type: outcome.convergence.source,
					path: runtimePublicSourcePath(outcome.load, paths),
					offline: outcome.convergence.offline,
				},
				convergence: outcome.convergence.outputs,
			},
			jsonExtras: {
				...(outcome.cliRollback ? { cliRollback: outcome.cliRollback } : {}),
				...(outcome.selfReexec ? { selfReexec: true, handoff: "cli_reexec" } : {}),
			},
			render: renderRuntimeInit(
				paths,
				`${outcome.convergence.mode}: generation ${outcome.convergence.manifest.generation}`,
				chalk.green,
			),
		});
		return;
	}

	const message = "runtime init manifest loader returned no desired state";
	repair("local", [message]);
}

async function runtimeWatchTick(
	paths: ReturnType<typeof getRuntimePaths>,
	opts: RuntimeWatchTickOptions,
): Promise<RuntimeWatchEvent | null> {
	return withRuntimeConvergeLockAsync(paths, async () =>
		runtimeWatchEventForOutcome(
			await convergeOnce(() => loadRuntimeManifestForWatch(paths, opts), paths, {
				continueOnCliUpdateError: true,
				recoverFailedSystemdUnits: opts.recoverFailedSystemdUnits,
				refreshCachedRuntimeProbes: opts.forceRefresh,
				hostedRuntimeContract: opts.hostedRuntimeContract,
				requireAppliedAuthority: true,
			}),
			paths,
		),
	);
}

async function convergeOnce(
	load: () => Promise<ConvergeLoadResult>,
	paths: RuntimePaths,
	policy: ConvergePolicy,
): Promise<ConvergeOutcome> {
	const { requireAppliedAuthority, ...apply } = policy;
	let reconciliation: RuntimeCliReconciliationResult;
	try {
		reconciliation = reconcilePendingRuntimeCliUpgrade(paths, ACTIVE_CLI_VERSION);
	} catch (error) {
		return { kind: "reconciliation_error", error: toErrorMessage(error) };
	}
	if (reconciliation.selfReexec) {
		return { kind: "cli_handoff", detail: { kind: "reconciliation", reconciliation } };
	}

	const requested = await profileRuntimeStepAsync("runtime.manifest", load);
	if (requested.kind === "idle") return requested;
	if (requested.kind === "cli_preparation") return requested;
	if (requested.kind === "failed") {
		if (requested.failure.mode !== "manifest-rejected")
			return { kind: "load_failed", failure: requested.failure };
		const errors = [...requested.failure.errors];
		const cliRollback = maybeRollbackFailedCliUpgrade(paths, errors);
		return {
			kind: "load_failed",
			failure: { ...requested.failure, errors },
			...(cliRollback.status !== "not_pending"
				? { cliRollback, selfReexec: cliRollback.status === "rolled_back" }
				: {}),
		};
	}
	if (requested.kind === "error") return { ...requested, kind: "apply_error" };
	if (requested.kind === "not_modified") {
		const completion = completePendingRuntimeCliUpgrade(paths, ACTIVE_CLI_VERSION);
		return { ...requested, selfReexec: completion.selfReexec };
	}

	let convergenceLoad = requested.load;
	let applyResult: RuntimeApplyResult;
	try {
		convergenceLoad = applyRuntimeBundleChannelsToManifestLoad(convergenceLoad, paths);
		if (requireAppliedAuthority && (!convergenceLoad.etag || !convergenceLoad.sourceRevision)) {
			throw new Error("runtime bundle is missing applied authority identity");
		}
		applyResult = await applyRuntimeManifestLoad(convergenceLoad, paths, apply);
	} catch (error) {
		const message = toErrorMessage(error);
		if (error instanceof SystemdReobservationRequiredError) {
			return {
				kind: "deferred",
				load: convergenceLoad,
				reason: "systemd_reobservation_required",
				convergence: runtimeConvergenceWithoutApply({
					load: convergenceLoad,
					paths,
					workspaceRoot: runtimeWorkspaceRoot(convergenceLoad.manifest, paths),
					enabledRuntimes: Object.entries(convergenceLoad.manifest.runtimes)
						.filter(([, runtime]) => runtime.enabled)
						.map(([name]) => name),
					installErrors: [message],
					projectedProviderIds: {},
				}),
			};
		}
		const errors = [message];
		const cliRollback = maybeRollbackFailedCliUpgrade(paths, errors);
		return {
			kind: "apply_error",
			error: message,
			errors,
			load: convergenceLoad,
			...(convergenceLoad.etag ? { etag: convergenceLoad.etag } : {}),
			...(cliRollback.status !== "not_pending"
				? {
						cliRollback,
						selfReexec: cliRollback.status === "rolled_back",
					}
				: {}),
		};
	}
	if (applyResult.kind === "cli_handoff") {
		return {
			kind: "cli_handoff",
			detail: { kind: "update", load: convergenceLoad, cliUpdate: applyResult.cliUpdate },
		};
	}
	if (applyResult.kind === "cli_update_failed") {
		return { kind: "cli_update_failed", load: convergenceLoad, cliUpdate: applyResult.cliUpdate };
	}
	if (applyResult.kind === "deferred") {
		return {
			kind: "deferred",
			load: convergenceLoad,
			reason: applyResult.reason,
			convergence: applyResult.convergence,
		};
	}

	const cliUpdateError =
		applyResult.cliUpdate.status === "error"
			? (applyResult.cliUpdate.error ?? "CLI update failed")
			: null;
	const runtimeErrors = [
		...(cliUpdateError ? [cliUpdateError] : []),
		...applyResult.convergence.installErrors,
	];
	const resourceProjectionErrors = [...applyResult.convergence.resourceProjectionErrors];
	let selfReexec = applyResult.cliUpdate.selfReexec;
	let cliRollback: RuntimeCliRollbackResult | null = null;
	let cliRollbackErrors: string[] = [];
	if (runtimeErrors.length > 0) {
		const rollbackErrors = [...runtimeErrors, ...resourceProjectionErrors];
		const errorCount = rollbackErrors.length;
		cliRollback = maybeRollbackFailedCliUpgrade(paths, rollbackErrors);
		cliRollbackErrors = rollbackErrors.slice(errorCount);
		if (cliRollback.status === "rolled_back") selfReexec = true;
	} else {
		const completion = completePendingRuntimeCliUpgrade(paths, ACTIVE_CLI_VERSION);
		selfReexec = selfReexec || completion.selfReexec;
	}
	return {
		kind: "converged",
		load: convergenceLoad,
		convergence: applyResult.convergence,
		cliUpdate: applyResult.cliUpdate,
		systemdApply: applyResult.systemdApply,
		runtimeErrors,
		resourceProjectionErrors,
		cliRollback,
		cliRollbackErrors,
		selfReexec,
	};
}

async function loadRuntimeManifestForWatch(
	paths: RuntimePaths,
	opts: RuntimeWatchTickOptions,
): Promise<ConvergeLoadResult> {
	if (opts.failureBackoff?.etag === null && opts.now < opts.failureBackoff.nextRetryAt) {
		return { kind: "idle" };
	}
	const active = readRuntimeAppliedState(paths);
	const retryDeferred =
		opts.failureBackoff !== undefined && opts.now < opts.failureBackoff.nextRetryAt;
	const manifestEtag =
		retryDeferred && opts.failureBackoff?.etag
			? opts.failureBackoff.etag
			: opts.forceRefresh
				? undefined
				: (active?.etag ?? undefined);
	const conditional = await loadRemoteRuntimeManifest(paths, {
		ifNoneMatch: manifestEtag,
		applyContext: opts.applyContext,
		prepareCli: (policy) => prepareRuntimeCliPolicy(policy, paths),
	});
	if ("cliPreparation" in conditional) return { kind: "cli_preparation", preparation: conditional };
	if ("errors" in conditional) {
		return retryDeferred &&
			opts.failureBackoff &&
			(!conditional.etag || conditional.etag === opts.failureBackoff.etag)
			? { kind: "idle" }
			: { kind: "failed", failure: conditional };
	}
	const responseEtag = conditional.etag ?? manifestEtag ?? null;
	if (retryDeferred && opts.failureBackoff?.etag === responseEtag) return { kind: "idle" };
	// A valid datasource may return 200 for an unchanged conditional request.
	// Reuse only exact committed input and apply authority, after full response
	// validation and the same snapshot checks as 304. Periodic forced repair still
	// reconverges native drift even when its manifest is unchanged.
	const unchangedContent =
		(egressSnapshotEnabled(paths) || openClawHotApplyEnabled()) &&
		!opts.forceRefresh &&
		!("notModified" in conditional) &&
		active !== null &&
		conditional.sourceRevision === active.sourceRevision &&
		conditional.sourcePath === active.contentIdentity.sourcePath &&
		runtimeAppliedContentIdentity(applyRuntimeBundleChannelsToManifestLoad(conditional)).sha256 ===
			active.contentIdentity.sha256;
	if (
		("notModified" in conditional || unchangedContent) &&
		active !== null &&
		active.etag === responseEtag &&
		runtimeApplyIdentitiesEqual(
			conditional.applyContext?.identity ?? null,
			runtimeAppliedApplyIdentity(active),
		)
	) {
		// Missing history requires an unconditional fetch to resolve cache policy.
		let snapshotReady = paths.mode !== "hosted";
		if (paths.mode === "hosted") {
			try {
				snapshotReady = migrateCommittedRuntimeSnapshot(paths, conditional.applyContext);
			} catch (error) {
				const message = "could not persist verified committed runtime snapshot";
				return {
					kind: "error",
					error: runtimeStorageError(error, message)?.message ?? message,
					etag: responseEtag,
				};
			}
		}
		if (snapshotReady)
			return {
				kind: "not_modified",
				sourcePath: conditional.sourcePath,
				etag: responseEtag,
				applied: active,
			};
	}

	try {
		const fresh =
			"notModified" in conditional
				? await loadRemoteRuntimeManifest(paths, {
						applyContext: opts.applyContext,
						prepareCli: (policy) => prepareRuntimeCliPolicy(policy, paths),
					})
				: conditional;
		if ("cliPreparation" in fresh) return { kind: "cli_preparation", preparation: fresh };
		if ("notModified" in fresh) {
			throw new Error("runtime manifest datasource returned 304 without If-None-Match");
		}
		if ("errors" in fresh) return { kind: "failed", failure: fresh };
		if (retryDeferred && opts.failureBackoff?.etag === fresh.etag) return { kind: "idle" };
		return { kind: "ready", load: fresh };
	} catch (error) {
		return {
			kind: "error",
			error: toErrorMessage(error),
			...(responseEtag ? { etag: responseEtag } : {}),
		};
	}
}

export function runtimeWatchEventForOutcome(
	outcome: ConvergeOutcome,
	paths: RuntimePaths,
): RuntimeWatchEvent | null {
	if (outcome.kind === "idle") return null;
	if (outcome.kind === "deferred") {
		const errors = [
			...outcome.convergence.installErrors,
			...outcome.convergence.resourceProjectionErrors,
		];
		return errors.length > 0
			? runtimeWatchError("final", errors, { etag: outcome.load.etag })
			: null;
	}
	if (outcome.kind === "reconciliation_error") {
		return runtimeWatchError("cli-update", [outcome.error], { selfReexec: false });
	}
	if (outcome.kind === "cli_preparation") {
		const { cliPreparation: cliUpdate, generation, etag } = outcome.preparation;
		const applied = runtimeAppliedStatus(paths);
		const detail = {
			activeGeneration: applied.activeGeneration,
			desiredGeneration: generation,
			instanceId: applied.instanceId,
			cliUpdate,
			etag,
			selfReexec: cliUpdate.selfReexec,
			systemdUnitsChanged: false,
			systemdApply: NO_SYSTEMD_APPLY,
		};
		return cliUpdate.selfReexec
			? runtimeWatchEvent({
					...detail,
					status: "cli_handoff",
					stage: "cli-update",
					handoff: "cli_reexec",
					selfReexec: true,
				})
			: runtimeWatchError("cli-update", [cliUpdate.error ?? "CLI update deferred"], detail);
	}
	if (outcome.kind === "cli_handoff") {
		if (outcome.detail.kind === "reconciliation") {
			return runtimeWatchEvent({
				status: "cli_handoff",
				stage: "cli-update",
				handoff: "cli_reexec",
				reconciliation: outcome.detail.reconciliation,
				selfReexec: true,
			});
		}
		const applied = runtimeAppliedStatus(paths);
		return runtimeWatchEvent({
			status: "cli_handoff",
			stage: "cli-update",
			handoff: "cli_reexec",
			activeGeneration: applied.activeGeneration,
			desiredGeneration: outcome.detail.load.manifest.generation,
			instanceId: applied.instanceId,
			cliUpdate: outcome.detail.cliUpdate,
			selfReexec: true,
			systemdUnitsChanged: false,
			systemdApply: NO_SYSTEMD_APPLY,
		});
	}
	if (outcome.kind === "load_failed") {
		const active = readRuntimeAppliedState(paths);
		const identity = active ? runtimeAppliedApplyIdentity(active) : null;
		const healthAuthority =
			active && identity
				? {
						...identity,
						instanceId: active.instanceId,
						sourceRevision: active.sourceRevision,
						etag: active.etag,
					}
				: null;
		const transportOnly =
			outcome.failure.failureKind === "transport" &&
			healthAuthority !== null &&
			runtimeWatchAllowsTransportDiagnostic(healthAuthority, paths) &&
			active !== null &&
			identity !== null &&
			outcome.failure.requestedApplyIdentity != null &&
			runtimeApplyIdentitiesEqual(outcome.failure.requestedApplyIdentity, identity);
		return runtimeWatchError(outcome.failure.stage, outcome.failure.errors, {
			mode: outcome.failure.mode,
			activeGeneration: outcome.failure.activeGeneration ?? null,
			rejectedGeneration: outcome.failure.rejectedGeneration ?? null,
			...(outcome.failure.etag ? { etag: outcome.failure.etag } : {}),
			...(outcome.cliRollback ? { cliRollback: outcome.cliRollback } : {}),
			...(outcome.selfReexec ? { selfReexec: true } : {}),
			...(transportOnly
				? {
						healthImpact: "manifest_transport",
						healthAuthority,
					}
				: {}),
		});
	}
	if (outcome.kind === "not_modified") {
		return runtimeWatchEvent({
			status: "not_modified",
			sourcePath: outcome.sourcePath,
			etag: outcome.etag,
			sourceRevision: outcome.applied.sourceRevision,
			generation: outcome.applied.generation,
			instanceId: outcome.applied.instanceId,
			selfReexec: outcome.selfReexec,
		});
	}
	if (outcome.kind === "apply_error") {
		return runtimeWatchError("final", outcome.errors ?? [outcome.error], {
			...(outcome.etag ? { etag: outcome.etag } : {}),
			...(outcome.load
				? {
						...runtimeAppliedStatus(paths),
						rejectedGeneration: outcome.load.manifest.generation,
					}
				: {}),
			...(outcome.cliRollback
				? { cliRollback: outcome.cliRollback, selfReexec: outcome.selfReexec }
				: {}),
		});
	}
	if (outcome.kind === "cli_update_failed") {
		const error = outcome.cliUpdate.error ?? "CLI update failed";
		const applied = runtimeAppliedStatus(paths);
		return runtimeWatchError("cli-update", [error], {
			activeGeneration: applied.activeGeneration,
			rejectedGeneration: outcome.load.manifest.generation,
			instanceId: applied.instanceId,
			etag: outcome.load.etag,
			cliUpdate: outcome.cliUpdate,
			selfReexec: outcome.cliUpdate.selfReexec,
			systemdUnitsChanged: false,
			systemdApply: NO_SYSTEMD_APPLY,
		});
	}

	const resourceProjectionOnly =
		outcome.runtimeErrors.length === 0 && outcome.resourceProjectionErrors.length > 0;
	const errors = [
		...outcome.runtimeErrors,
		...outcome.resourceProjectionErrors,
		...outcome.cliRollbackErrors,
	];
	const systemdUnitsChanged =
		outcome.systemdApply.systemUnitsChanged.length > 0 ||
		outcome.systemdApply.userUnitsChanged.length > 0;
	if (errors.length > 0) {
		const agentPlugins = outcome.load.sourceRevision
			? failedHostedAgentPluginsObservation(
					outcome.load.manifest,
					outcome.load.sourceRevision,
					outcome.convergence.agentPluginFailedNames,
				)
			: null;
		const applied = runtimeAppliedStatus(paths);
		return runtimeWatchError(
			outcome.cliUpdate.status === "error" ? "cli-update" : "final",
			errors,
			{
				activeGeneration: applied.activeGeneration,
				rejectedGeneration: resourceProjectionOnly ? null : outcome.convergence.manifest.generation,
				instanceId: applied.instanceId,
				etag: outcome.load.etag,
				cliUpdate: outcome.cliUpdate,
				...(outcome.cliRollback ? { cliRollback: outcome.cliRollback } : {}),
				selfReexec: outcome.selfReexec,
				systemdUnitsChanged,
				systemdApply: outcome.systemdApply,
				convergence: outcome.convergence.outputs,
				...(resourceProjectionOnly ? { healthImpact: "resource_projection" } : {}),
				...(agentPlugins ? { agentPlugins } : {}),
			},
		);
	}
	return runtimeWatchEvent({
		status: "applied",
		sourcePath: runtimePublicSourcePath(outcome.load, paths),
		etag: outcome.load.etag,
		sourceRevision: outcome.load.sourceRevision,
		generation: outcome.convergence.manifest.generation,
		instanceId: outcome.convergence.manifest.instanceId,
		enabledRuntimes: outcome.convergence.enabledRuntimes,
		cliUpdate: outcome.cliUpdate,
		selfReexec: outcome.selfReexec,
		systemdUnitsChanged,
		systemdApply: outcome.systemdApply,
		convergence: outcome.convergence.outputs,
		...(outcome.convergence.skillGuardRefusals?.length
			? { skillGuardRefusals: outcome.convergence.skillGuardRefusals }
			: {}),
		...(outcome.convergence.hermesNativeEnvConflicts.length
			? { hermesNativeEnvConflicts: outcome.convergence.hermesNativeEnvConflicts }
			: {}),
		...(outcome.convergence.managedLocaleConflicts.length
			? { managedLocaleConflicts: outcome.convergence.managedLocaleConflicts }
			: {}),
	});
}

function runtimeWatchFailureBackoff(
	previous: RuntimeWatchFailureBackoff | null,
	event: RuntimeWatchEvent,
	now: number,
): RuntimeWatchFailureBackoff {
	const etag = event.etag ?? null;
	const backoffMs = nextBoundedBackoffMs(previous?.etag === etag ? previous.backoffMs : 0);
	return {
		backoffMs,
		etag,
		nextRetryAt: now + backoffMs,
	};
}

export async function applyRuntimeManifestLoad(
	load: RuntimeManifestLoad,
	paths: RuntimePaths,
	opts: RuntimeManifestApplyOptions = {},
): Promise<RuntimeApplyResult> {
	const contentRevision = runtimePublicContentRevision(load);
	const applyIdentity = load.applyContext?.identity ?? null;
	return applyRuntimeDesiredState(load, paths, {
		...opts,
		authorityCommit: (convergence, authority) =>
			commitRuntimeAppliedState({
				load,
				paths,
				etag: load.etag ?? `"sha256:${contentRevision}"`,
				sourceRevision: load.sourceRevision ?? contentRevision,
				convergence,
				applyIdentity,
				activated: authority.activated,
				officialServiceCommandRevisions: authority.officialServiceCommandRevisions,
				skillEvidence: authority.skillEvidence,
			}),
		requireSystemdApplied: applyIdentity !== null,
	});
}

async function applyRuntimeDesiredState(
	load: RuntimeManifestLoad,
	paths: ReturnType<typeof getRuntimePaths>,
	opts: RuntimeApplyOptions = {},
): Promise<RuntimeApplyResult> {
	let preparedHostedAgentPlugins = opts.preparedHostedAgentPlugins;
	const resourcePreparationFailures: RuntimeResourcePreparationFailures = {};
	let preservePreparedAgentPluginArchives = false;
	try {
		let cliUpdate = opts.preparedCliUpdate;
		if (!cliUpdate) {
			try {
				cliUpdate = applyRuntimeCliDesiredState(load.manifest, paths, {
					runningVersion: ACTIVE_CLI_VERSION,
				});
			} catch (error) {
				if (!opts.continueOnCliUpdateError) throw error;
				return {
					kind: "cli_update_failed",
					cliUpdate: runtimeCliUpdateError(load.manifest, paths, error),
				};
			}
		}
		if (cliUpdate.status === "error") {
			if (!opts.continueOnCliUpdateError) {
				throw new Error(cliUpdate.error ?? "CLI update failed");
			}
			return { kind: "cli_update_failed", cliUpdate };
		}
		if (cliUpdate.selfReexec) {
			return { kind: "cli_handoff", cliUpdate };
		}
		if (preparedHostedAgentPlugins === undefined) {
			try {
				preparedHostedAgentPlugins = await prepareHostedAgentPluginPackages(load.manifest, paths, {
					offline: load.offline,
				});
			} catch (error) {
				resourcePreparationFailures.agentPlugins = {
					error: `runtime Agent Plugin package preparation failed: ${toErrorMessage(error)}`,
					installationNames: Object.keys(
						load.manifest.projection?.agentPlugins?.installations ?? {},
					).sort(),
				};
			}
		}
		let preparedHostedSourcedSkills = opts.preparedHostedSourcedSkills;
		if (preparedHostedSourcedSkills === undefined) {
			try {
				preparedHostedSourcedSkills = await prepareHostedSkillArchives(load.manifest, paths, {
					authToken: load.applyContext?.manifestSource.auth.token,
				});
			} catch (error) {
				resourcePreparationFailures.sourcedSkills = `runtime sourced Skill archive preparation failed: ${toErrorMessage(error)}`;
			}
		}
		const previousSystemdUnits = readSystemdUnitSnapshot(paths);
		let systemdApply = {
			applied: false,
			systemUnitsChanged: [] as string[],
			userUnitsChanged: [] as string[],
		};
		let egressPrerequisiteApply: typeof systemdApply | null = null;
		let egressPrerequisiteActivated = false;
		let finishEarlyEgress: (() => void) | null = null;
		const previousCommitted = load.applyContext
			? loadCommittedRuntimeManifest(paths, load.applyContext)
			: null;
		const previousRunConfigs =
			previousCommitted && "manifest" in previousCommitted
				? captureRuntimeRunConfigs(previousCommitted.manifest, paths)
				: undefined;
		const convergence = convergeRuntimeManifest(load, paths, {
			cacheLastGood: false,
			retainedRunConfigs: opts.retainedRunConfigs,
			hostedRuntimeContract: opts.hostedRuntimeContract,
			refreshCachedRuntimeProbes: opts.refreshCachedRuntimeProbes,
			preparedHostedSourcedSkills,
			...(preparedHostedAgentPlugins ? { preparedHostedAgentPlugins } : {}),
			...(Object.keys(resourcePreparationFailures).length > 0
				? { resourcePreparationFailures }
				: {}),
			...(opts.hostedAgentPluginCommandRunner
				? { hostedAgentPluginCommandRunner: opts.hostedAgentPluginCommandRunner }
				: {}),
			commitAuthority: (committedConvergence, authority) => {
				if (opts.requireSystemdApplied && !systemdApply.applied) {
					throw new Error("systemd apply did not activate the rendered runtime manifest");
				}
				opts.authorityCommit?.(committedConvergence, authority);
			},
			systemdApply: {
				assertIdle: () => assertSystemdRuntimeIdle(paths, previousSystemdUnits),
				beginEgressPrerequisite: () => {
					finishEarlyEgress = beginFirstApplyEgress(paths, previousSystemdUnits);
				},
				transactionalFileRemoval: true,
				activateEgressPrerequisite: () => {
					const warmEgress = adoptableWarmEgress(paths);
					if (warmEgress) waitForEgressSnapshot(paths);
					const earlyEgress = finishEarlyEgress !== null || warmEgress;
					finishEarlyEgress?.();
					finishEarlyEgress = null;
					const candidateSystemdUnits = readSystemdUnitSnapshot(paths);
					try {
						const prerequisite = applySystemdRuntimeUpdate(
							paths,
							previousSystemdUnits,
							candidateSystemdUnits,
							{
								activationScope: {
									systemUnits: [RUNTIME_SIDECAR_SYSTEM_UNIT],
									userUnits: [],
								},
								recoverFailedUnits: opts.recoverFailedSystemdUnits,
								restartChangedUnits: load.source === "last-good-cache",
								skipActivatedSystemUnits: earlyEgress ? [RUNTIME_SIDECAR_SYSTEM_UNIT] : [],
							},
						);
						if (prerequisite.applied) {
							assertRuntimeUserCanRead(paths.egressSystemCaFile, paths.userHome);
							egressPrerequisiteActivated = true;
						}
						egressPrerequisiteApply = prerequisite;
						return prerequisite;
					} catch (error) {
						if (error instanceof SystemdReobservationRequiredError) throw error;
						throw new Error(
							`transparent-egress prerequisite activation failed: ${toErrorMessage(error)}`,
						);
					}
				},
				activate: ({
					staleSystemUnits,
					staleUserUnits,
					invalidatedUserUnits,
					removeStaleFiles,
				}) => {
					const warmEgress = adoptableWarmEgress(paths);
					if (warmEgress) {
						waitForEgressSnapshot(paths);
						egressPrerequisiteActivated = true;
						assertRuntimeUserCanRead(paths.egressSystemCaFile, paths.userHome);
					}
					if (finishEarlyEgress) {
						finishEarlyEgress();
						finishEarlyEgress = null;
						egressPrerequisiteActivated = true;
						assertRuntimeUserCanRead(paths.egressSystemCaFile, paths.userHome);
					}
					// Official installers run after the prerequisite phase and add their
					// base units, so final reconciliation must observe a fresh rendered state.
					const candidateSystemdUnits = readSystemdUnitSnapshot(paths);
					try {
						const activationTarget = withoutStaleSystemdUnits(
							candidateSystemdUnits,
							staleSystemUnits,
							staleUserUnits,
						);
						const adoptUserUnits = adoptableWarmOpenClawGatewayUnits(paths).filter(
							(unit) => !invalidatedUserUnits.includes(unit),
						);
						const activation = applySystemdRuntimeUpdate(
							paths,
							previousSystemdUnits,
							activationTarget,
							{
								recoverFailedUnits: opts.recoverFailedSystemdUnits,
								restartChangedUnits: load.source === "last-good-cache",
								invalidatedUserUnits,
								removeStaleFiles,
								desiredIdentity: {
									generation: load.manifest.generation,
									sourceRevision: load.sourceRevision ?? null,
								},
								skipActivatedSystemUnits: egressPrerequisiteActivated
									? [RUNTIME_SIDECAR_SYSTEM_UNIT]
									: [],
								adoptUserUnits,
								earlyFreshHermes: warmEgress,
							},
						);
						if (activation.applied && adoptUserUnits.length > 0) {
							consumeWarmOpenClawGateway(paths);
						}
						if (
							activation.applied &&
							activationTarget.system.has(RUNTIME_SIDECAR_SYSTEM_UNIT) &&
							egressSnapshotEnabled(paths)
						) {
							waitForEgressSnapshot(paths);
							consumeWarmEgress(paths);
						}
						systemdApply = {
							applied: activation.applied && (egressPrerequisiteApply?.applied ?? true),
							systemUnitsChanged: [
								...new Set([
									...(egressPrerequisiteApply?.systemUnitsChanged ?? []),
									...activation.systemUnitsChanged,
								]),
							].sort(),
							userUnitsChanged: [
								...new Set([
									...(egressPrerequisiteApply?.userUnitsChanged ?? []),
									...activation.userUnitsChanged,
								]),
							].sort(),
						};
						return { ...systemdApply, activated: activation.activated };
					} catch (error) {
						if (error instanceof SystemdReobservationRequiredError) throw error;
						throw new Error(`systemd apply failed: ${toErrorMessage(error)}`);
					}
				},
			},
		});
		if (convergence.deferredReason) {
			// Native plugin mutations/receipts may already exist. Keep their
			// archives available for the next observation and reconciliation.
			preservePreparedAgentPluginArchives =
				convergence.deferredReason === "systemd_reobservation_required";
			return {
				kind: "deferred",
				reason: convergence.deferredReason,
				convergence,
				cliUpdate,
			};
		}
		if (
			convergence.installErrors.length > 0 &&
			load.source !== "last-good-cache" &&
			load.applyContext
		) {
			const committed = loadCommittedRuntimeManifest(paths, load.applyContext);
			if ("errors" in committed) {
				convergence.installErrors.push(`last-good replay failed: ${committed.errors.join("; ")}`);
			} else {
				const replayOptions = {
					...opts,
					preparedCliUpdate: cliUpdate,
					retainedRunConfigs: previousRunConfigs,
				};
				delete replayOptions.authorityCommit;
				delete replayOptions.preparedHostedAgentPlugins;
				delete replayOptions.preparedHostedSourcedSkills;
				const replay = await applyRuntimeDesiredState(committed, paths, replayOptions);
				if (replay.kind === "deferred") {
					preservePreparedAgentPluginArchives = true;
					return {
						...replay,
						convergence: {
							...convergence,
							deferredReason: replay.reason,
							installErrors: [...convergence.installErrors, ...replay.convergence.installErrors],
							resourceProjectionErrors: [
								...convergence.resourceProjectionErrors,
								...replay.convergence.resourceProjectionErrors,
							],
							skillGuardRefusals: [
								...(convergence.skillGuardRefusals ?? []),
								...(replay.convergence.skillGuardRefusals ?? []),
							],
							hermesNativeEnvConflicts: [
								...convergence.hermesNativeEnvConflicts,
								...replay.convergence.hermesNativeEnvConflicts,
							],
							managedLocaleConflicts: [
								...convergence.managedLocaleConflicts,
								...replay.convergence.managedLocaleConflicts,
							],
						},
					};
				}
				if (replay.kind !== "converged") {
					convergence.installErrors.push(
						`last-good replay failed: runtime ${replay.kind.replaceAll("_", " ")}`,
					);
				} else {
					const replayErrors = [
						...replay.convergence.installErrors,
						...replay.convergence.resourceProjectionErrors,
					];
					if (replayErrors.length > 0) {
						convergence.installErrors.push(`last-good replay failed: ${replayErrors.join("; ")}`);
					} else {
						systemdApply = replay.systemdApply;
						// Replay has validated the committed services again. Its run files
						// may have been restored after a late failure or an interrupted apply.
						// Record that real activation without advancing the applied receipt.
						const applied = readRuntimeAppliedState(paths);
						if (
							systemdApply.applied &&
							applied?.contentIdentity.sha256 === runtimeAppliedContentIdentity(committed).sha256
						) {
							persistComponentActivations(committed, paths, (scope, unit) =>
								readComponentServiceState(paths, scope, unit),
							);
							clearSystemdActivationJournal(paths);
						}
					}
				}
			}
		}
		if (convergence.installErrors.length === 0) {
			preservePreparedAgentPluginArchives = true;
			try {
				gcHostedSkillArchives(load.manifest, paths);
			} catch (error) {
				console.warn(`post-commit Skill archive cleanup deferred: ${toErrorMessage(error)}`);
			}
			try {
				gcHostedAgentPluginArchives(
					readHostedAgentPluginReceipt(paths),
					paths,
					[...(preparedHostedAgentPlugins?.desired.values() ?? [])].map(
						(plugin) => plugin.installation.ownershipIdentity,
					),
				);
			} catch (error) {
				console.warn(`post-commit Agent Plugin archive cleanup deferred: ${toErrorMessage(error)}`);
			}
		}
		return { kind: "converged", cliUpdate, convergence, systemdApply };
	} finally {
		if (!preservePreparedAgentPluginArchives) {
			cleanupHostedAgentPluginTransientArchives(preparedHostedAgentPlugins ?? null, paths);
		}
	}
}

function prepareRuntimeCliPolicy(
	policy: Pick<RuntimeManifestLoad["manifest"], "clawdiCli">,
	paths: RuntimePaths,
): RuntimeCliUpdateResult {
	try {
		return applyRuntimeCliDesiredState(policy, paths, { runningVersion: ACTIVE_CLI_VERSION });
	} catch (error) {
		return runtimeCliUpdateError(policy, paths, error);
	}
}

function runtimeCliUpdateError(
	manifest: Pick<RuntimeManifestLoad["manifest"], "clawdiCli">,
	paths: ReturnType<typeof getRuntimePaths>,
	error: unknown,
): RuntimeCliUpdateResult {
	const rawRegistry = manifest.clawdiCli?.registry;
	return {
		status: "error",
		packageSpec: manifest.clawdiCli?.packageSpec?.trim() || null,
		registry: typeof rawRegistry === "string" && rawRegistry.trim() ? rawRegistry.trim() : null,
		npmPrefix: paths.cliNpmPrefix,
		npmCache: paths.cliNpmCache,
		activePath: paths.cliManagedBin,
		activeTarget: null,
		version: null,
		retryAt: null,
		selfReexec: false,
		error: toErrorMessage(error),
	};
}

function maybeRollbackFailedCliUpgrade(
	paths: RuntimePaths,
	errors: string[],
): RuntimeCliRollbackResult {
	const rollback = rollbackPendingRuntimeCliUpgrade(
		paths,
		`first converge after CLI upgrade failed: ${errors[0] ?? "unknown error"}`,
	);
	if (rollback.status === "rolled_back") {
		errors.push(
			`rolled back clawdi CLI ${rollback.version} to previous version ${rollback.previousVersion ?? "unknown"}`,
		);
	} else if (rollback.status === "error") {
		errors.push(`failed to roll back clawdi CLI ${rollback.version}: ${rollback.error}`);
	}
	return rollback;
}

export async function runtimeWatch(opts: RuntimeWatchOptions = {}) {
	const paths = getRuntimePaths();
	const mode = detectRuntimeMode();
	const intervalMs = parsePositiveMs(opts.intervalMs, RUNTIME_WATCH_INTERVAL_MS, "--interval-ms");
	const selfHealMs = parsePositiveMs(opts.selfHealMs, RUNTIME_WATCH_SELF_HEAL_MS, "--self-heal-ms");
	let nextCliInstallRetryAt = 0;
	let vaultRetryAt = 0;
	let vaultBackoffMs = 0;
	let failureBackoff: RuntimeWatchFailureBackoff | null = null;
	const wakeSignal = createRuntimeWatchWakeSignal();
	let notificationSubscription: RuntimeWatchNotificationSubscription | null = null;

	if (mode !== "hosted") {
		const event = runtimeWatchError("detect", ["runtime watch requires hosted runtime mode"]);
		emitRuntimeWatchEvent(event, opts.json);
		process.exitCode = 2;
		return;
	}
	let applyContext: RuntimeApplyContext;
	try {
		applyContext = opts.applyContext ?? readRuntimeApplyContext();
		assertHostedRuntimeContract(paths, applyContext, {
			...opts.hostedRuntimeContract,
			platformRoots: "deferred",
		});
	} catch (error) {
		const message = toErrorMessage(error);
		const event = runtimeWatchError("detect", [message]);
		emitRuntimeWatchEvent(event, opts.json);
		process.exitCode = 20;
		return;
	}

	try {
		ensureRuntimeStateDirs(paths);
	} catch (error) {
		const message = `could not create runtime state directories: ${toErrorMessage(error)}`;
		const event = runtimeWatchError("detect", [message]);
		emitRuntimeWatchEvent(event, opts.json);
		process.exitCode = 20;
		return;
	}

	try {
		notificationSubscription = ensureRuntimeWatchNotificationSubscription(
			notificationSubscription,
			paths,
			wakeSignal,
			opts,
		);
		// Startup work must not consume the self-heal interval. The first watch
		// tick should remain conditional, with full refresh timing measured from
		// the point at which the polling loop is ready.
		let lastFullFetchAt = Date.now();
		for (;;) {
			if (opts.abort?.aborted) return;
			const tickNow = Date.now();
			const cliInstallRetryDue = nextCliInstallRetryAt > 0 && tickNow >= nextCliInstallRetryAt;
			const failureRetryDue = failureBackoff !== null && tickNow >= failureBackoff.nextRetryAt;
			// Full refreshes also re-resolve floating CLI channels when manifest ETags are unchanged.
			const forceRefresh =
				tickNow - lastFullFetchAt >= selfHealMs || cliInstallRetryDue || failureRetryDue;
			const fullFetchAttempted =
				forceRefresh && (!failureBackoff || tickNow >= failureBackoff.nextRetryAt);
			let event: RuntimeWatchEvent | null;
			try {
				event = await runtimeWatchTick(paths, {
					forceRefresh,
					applyContext,
					hostedRuntimeContract: opts.hostedRuntimeContract,
					failureBackoff: failureBackoff ?? undefined,
					now: tickNow,
					// Conditional retries run every 15 seconds. Recover failed units
					// only on the five-minute full refresh, or once in one-shot mode.
					recoverFailedSystemdUnits: forceRefresh || opts.once === true,
				});
			} catch (error) {
				const message = toErrorMessage(error);
				event = runtimeWatchError("watch", [message]);
			}
			if (!event?.selfReexec && Date.now() >= vaultRetryAt) {
				try {
					const config = readRuntimeWatchNotificationConfig(paths);
					if (config) {
						const bundle = loadCommittedRuntimeManifest(paths);
						if (!("manifest" in bundle))
							throw new Error("committed runtime snapshot is unavailable");
						const workspace = bundle.manifest.runtimes.openclaw?.enabled
							? resolveHostedOpenClawWorkspace(paths.userHome)
							: runtimeWorkspaceRoot(bundle.manifest, paths);
						await syncRuntimeVaultFiles({
							...config,
							agentId: config.environmentId,
							home: paths.userHome,
							workspace,
							paths,
							receiptPath: join(paths.serviceStateRoot, "vault-files.json"),
						});
					}
					vaultBackoffMs = 0;
					vaultRetryAt = 0;
				} catch {
					vaultBackoffMs = nextBoundedBackoffMs(vaultBackoffMs);
					vaultRetryAt = Date.now() + vaultBackoffMs;
					console.error(
						"Runtime Vault file sync deferred; retrying without restarting native agents.",
					);
				}
			}
			if (event !== null) {
				const cliUpdateStatus = event.cliUpdate?.status;
				const retryAt = event.cliUpdate?.retryAt;
				const parsedRetryAt = retryAt === null || retryAt === undefined ? NaN : Date.parse(retryAt);
				const cliRetryAt = Number.isFinite(parsedRetryAt) ? parsedRetryAt : null;
				if (cliRetryAt !== null) {
					nextCliInstallRetryAt = cliRetryAt;
				} else if (
					cliUpdateStatus === "installed" ||
					cliUpdateStatus === "current" ||
					cliUpdateStatus === "not_requested"
				) {
					nextCliInstallRetryAt = 0;
				}
				if (event.status === "error" && event.stage !== "cli-update") {
					failureBackoff = runtimeWatchFailureBackoff(failureBackoff, event, Date.now());
				} else if (event.status !== "error" || event.stage === "cli-update") {
					failureBackoff = null;
				}
				if (event.status === "applied" || fullFetchAttempted) lastFullFetchAt = Date.now();
				writeRuntimeWatchStatus(event, paths);
				emitRuntimeWatchEvent(event, opts.json);
			}
			notificationSubscription = ensureRuntimeWatchNotificationSubscription(
				notificationSubscription,
				paths,
				wakeSignal,
				opts,
			);
			if (event !== null && opts.once) {
				if (event.status === "error") process.exitCode = 1;
				else process.exitCode = 0;
				return;
			}
			if (event?.selfReexec === true || opts.abort?.aborted) {
				return;
			}
			// Per-cycle jitter keeps hosts started by the same rollout from
			// synchronizing fallback polls. SSE notifications still wake immediately.
			if ((await wakeSignal.wait(runtimeWatchPollDelayMs(intervalMs), opts.abort)) === "aborted") {
				return;
			}
		}
	} finally {
		notificationSubscription?.abort.abort();
		await notificationSubscription?.task.catch(() => {});
	}
}

function nextBoundedBackoffMs(previousMs: number): number {
	if (previousMs <= 0) return RUNTIME_WATCH_INITIAL_BACKOFF_MS;
	return Math.min(previousMs * 2, RUNTIME_WATCH_MAX_BACKOFF_MS);
}
