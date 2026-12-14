import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { components } from "@clawdi/shared/api";
import JSON5 from "json5";
import { parse as parseYaml } from "yaml";
import { safeTruncate, sanitizeMetadata } from "../lib/sanitize";
import { USER_ACTIVITY_COUNT_MAX_SKEW_MS } from "../lib/session-activity";
import { getCliVersion } from "../lib/version";
import { toErrorMessage } from "../serve/log";
import {
	type RuntimeAppliedState,
	readRuntimeAppliedState,
	runtimeAppliedApplyIdentity,
	runtimeContentSha256,
} from "./applied-state";
import {
	resolveRuntimeApplyGeneration,
	runtimeApplyIdentitiesEqual,
	runtimeApplyIdentitySchema,
} from "./apply-identity";
import { type RuntimeCliBootstrapStatus, readRuntimeCliBootstrapStatus } from "./cli-update";
import {
	type ComponentServiceState,
	componentConfigurationRevision,
	hermesUiUnit,
	observeComponents,
} from "./component-observation";
import { egressSnapshotEnabled } from "./egress-snapshot";
import {
	configuredHermesPlatforms,
	hermesChannelStates,
	hermesGatewayIsReady,
	hermesRestartDrain,
} from "./hermes-channel-health";
import { hermesWebappDiagnostic, hermesWebappIssue } from "./hermes-webapp";
import { readHostedAgentPluginsObservation } from "./hosted-agent-plugin-observation";
import { installedOpenClawCommandPath } from "./hosted-openclaw-context";
import { readHostedSkillsObservation } from "./hosted-skill-observation";
import { providerHealthReasons } from "./manifest-providers";
import { hostedRuntimeBundleV2Schema, loadCommittedRuntimeManifest } from "./manifest-source";
import { openClawHotApplyEnabled } from "./openclaw-warm-gateway";
import { getRuntimePaths, type RuntimePaths } from "./paths";
import { profileRuntimeStep, profileRuntimeStepAsync } from "./profile";
import { execRuntimeUserCommand, spawnRuntimeUserCommand } from "./runtime-user-command";
import { runtimeSecretValue } from "./secret-values";
import { type RuntimeBootStatus, readRuntimeBootStatus } from "./state";
import { managedRuntimeSystemdUnitEntries, parseSystemctlShow, systemctlPath } from "./systemd";
import { runtimeUserName } from "./systemd-user";
import {
	RUNTIME_USER_ACTIVITY_CLASSIFIER_VERSION,
	readRuntimeUserActivityState,
	runtimeUserActivityStatePath,
} from "./user-activity-state";

type JsonRecord = Record<string, unknown>;
type ObservedStatus = "ok" | "error" | "unknown";
export type HostedRuntimeObserved = components["schemas"]["HostedRuntimeObservedV2"] &
	Pick<
		components["schemas"]["RuntimeObservationEventV2"],
		| "agentPlugins"
		| "userActivity"
		| "skills"
		| "components"
		| "providerConflicts"
		| "serviceWithdrawals"
		| "integrations"
		| "runtimeRestart"
	>;
type HostedRuntimeObservedBoot = components["schemas"]["HostedRuntimeObservedBootV1"];
type HostedRuntimeObservedCli = components["schemas"]["HostedRuntimeObservedCliV1"];
type HostedRuntimeObservedProviderPayload =
	components["schemas"]["HostedRuntimeObservedProviderPayload"];
type HostedRuntimeObservedProviders = Record<string, HostedRuntimeObservedProviderPayload>;
type HostedRuntimeObservedSystemd = components["schemas"]["HostedRuntimeObservedSystemdV1"];
type HostedRuntimeObservedSystemdUnit = components["schemas"]["HostedRuntimeObservedSystemdUnitV1"];

const SYSTEMD_STATUS_TIMEOUT_MS = 1_000;
const RUNTIME_READINESS_TIMEOUT_MS = 3_000;
const execFileAsync = promisify(execFile);
const SYSTEMD_FAILURE_EVIDENCE_MAX_LENGTH = 500;
const SYSTEMD_OBSERVED_UNIT_LIMIT = 30;
const SENSITIVE_FAILURE_EVIDENCE =
	/(?:^|[^a-z0-9])(?:api[_-]?key|key|token|secret|password|passwd|credential|authorization|bearer)(?:[^a-z0-9]|$)|(?:^|\s)[A-Z][A-Z0-9_]{1,}=|(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|clawdi_)[a-z0-9_-]+/i;

export async function readHostedRuntimeObserved(
	paths: RuntimePaths = getRuntimePaths(),
	options: {
		reportedAt?: string;
		appliedState?: RuntimeAppliedState | null;
		includeAgentPlugins?: boolean;
		includeSkills?: boolean;
		includeUserActivity?: boolean;
		includeComponents?: boolean;
		includeProviderConflicts?: boolean;
		includeServiceWithdrawals?: boolean;
		includeIntegrations?: boolean;
		includeRuntimeRestart?: boolean;
	} = {},
): Promise<HostedRuntimeObserved | null> {
	if (paths.mode !== "hosted") return null;
	const boot = readRuntimeBootStatus(paths);
	const appliedState =
		options.appliedState === undefined ? readRuntimeAppliedState(paths) : options.appliedState;
	const watchStatus = readJsonRecord(paths.runtimeWatchStatus);
	const activeCliVersion = getCliVersion();
	const cliBootstrap = readRuntimeCliBootstrapStatus(paths);
	const servingSamples = observationServingSamples(paths, appliedState);
	const systemd = await profileRuntimeStepAsync("observation.systemd", () =>
		readSystemdObserved(paths, appliedState, boot.status?.enabledRuntimes ?? [], servingSamples),
	);
	const committed = loadCommittedRuntimeManifest(paths);
	const providers = readProviderObserved(paths, committed);
	const appliedAuthority = appliedState
		? {
				etag: appliedState.etag,
				sourceRevision: appliedState.sourceRevision,
				generation: resolveRuntimeApplyGeneration(appliedState),
				instanceId: appliedState.instanceId,
				appliedProviderIds: [...appliedState.providerIds],
			}
		: null;

	const observed: HostedRuntimeObserved = {
		schemaVersion: "clawdi.hostedRuntimeObserved.v2",
		reportedAt: options.reportedAt ?? new Date().toISOString(),
		runtimeMode: paths.mode,
		status: observedStatus(boot.status, watchStatus, systemd, providers, appliedState),
		activeCliVersion,
		applied: appliedAuthority,
		boot: boot.status ? summarizeBootStatus(boot.status) : null,
		cli: observedCli(cliBootstrap),
	};
	if (systemd) {
		observed.systemd = {
			...systemd,
			units: representativeSystemdUnits(
				systemd.units.filter((unit) => unit.scope === "system"),
				systemd.units.filter((unit) => unit.scope === "user"),
			),
		};
		if (systemd.unitCount > observed.systemd.units.length) observed.truncated = true;
	}
	if (providers) observed.providers = providers;
	if (appliedState && options.includeAgentPlugins) {
		const agentPlugins = readHostedAgentPluginsObservation({
			paths,
			applied: appliedState,
			watchStatus,
		});
		if (agentPlugins) observed.agentPlugins = agentPlugins;
	}
	if (appliedState && options.includeSkills) {
		const skills = readHostedSkillsObservation(appliedState);
		if (skills) {
			observed.skills = skills;
			if (skills.truncated) observed.truncated = true;
		}
	}
	// Skipped providers are committed state, not health: native configuration kept ownership.
	if (appliedState?.providerConflicts && options.includeProviderConflicts)
		observed.providerConflicts = { schemaVersion: 1, entries: appliedState.providerConflicts };
	// Withdrawn optional services belong to the committed generation that is actually running.
	if (appliedState?.serviceWithdrawals && options.includeServiceWithdrawals)
		observed.serviceWithdrawals = { schemaVersion: 1, entries: appliedState.serviceWithdrawals };
	if (options.includeUserActivity) {
		const userActivity = observedUserActivity(boot.status, observed.reportedAt);
		if (userActivity) observed.userActivity = userActivity;
	}
	if (appliedState && options.includeComponents) {
		const proof = await profileRuntimeStepAsync("observation.components", () =>
			observeComponents(
				paths,
				appliedState,
				(scope, unit) => readComponentServiceState(paths, scope, unit),
				(component) =>
					component === "files"
						? runtimeComponentIsReady(component, paths)
						: servingSamples
								.read(
									component === "hermes-ui"
										? hermesUiUnit(appliedState)
										: "openclaw-gateway.service",
								)
								.then((sample) => sample.componentReady),
			),
		);
		if (proof) {
			observed.components = proof;
			if (observed.status === "ok" && proof.entries.some((entry) => entry.status !== "ok"))
				observed.status = "unknown";
		}
	}
	// Optional evidence collection may separate the two consumers. Validate all
	// sampled services again even when no component receipt could be admitted.
	if (systemd) {
		for (const unit of systemd.units) {
			if (unit.scope !== "user" || !servingSamples.has(unit.name)) continue;
			const sample = await servingSamples.read(unit.name);
			if (options.includeIntegrations && sample.integrations)
				observed.integrations = sample.integrations;
			if (options.includeRuntimeRestart && sample.runtimeRestart)
				observed.runtimeRestart = sample.runtimeRestart;
			if (!sample.serviceReady && unit.status === "ok") {
				unit.status = "unknown";
				unit.error = sample.error ?? "Runtime service readiness is not established";
			}
			if (!sample.componentReady) {
				const component = unit.name === hermesUiUnit(appliedState) ? "hermes-ui" : "openclaw-ui";
				const entry = observed.components?.entries.find(
					(candidate) => candidate.component === component,
				);
				if (entry) entry.status = "unknown";
			}
		}
		if (observed.systemd) observed.systemd.status = systemdUnitsStatus(systemd.units);
		if (observed.status === "ok" && systemdReadinessStatus(systemd.units) !== "ok")
			observed.status = "unknown";
		if (
			observed.status === "ok" &&
			observed.components?.entries.some((entry) => entry.status !== "ok")
		)
			observed.status = "unknown";
	}

	// Reject the whole snapshot when its parent authority or health changed while
	// any asynchronous probe ran. Dropping only component proof leaves a stale
	// aggregate success available to legacy admission readers.
	if (runtimeContentSha256(readRuntimeAppliedState(paths)) !== runtimeContentSha256(appliedState))
		return profileRuntimeStep("observation.discard.applied-parent", () => null);
	if (runtimeContentSha256(readRuntimeBootStatus(paths)) !== runtimeContentSha256(boot))
		return profileRuntimeStep("observation.discard.boot-parent", () => null);
	if (
		watchStatusRevision(readJsonRecord(paths.runtimeWatchStatus), appliedState, paths) !==
		watchStatusRevision(watchStatus, appliedState, paths)
	)
		return profileRuntimeStep("observation.discard.watch-parent", () => null);
	for (const [unit, label] of [
		["clawdi-hermes-dashboard.service", "observation.pending.hermes-dashboard"],
		["hermes-gateway.service", "observation.pending.hermes-gateway"],
		["openclaw-gateway.service", "observation.pending.openclaw-gateway"],
		["clawdi-files.service", "observation.pending.files"],
		["clawdi-daemon.service", "observation.pending.daemon"],
	] as const) {
		if (observed.systemd?.units.some((entry) => entry.name === unit && entry.status !== "ok"))
			profileRuntimeStep(label, () => null);
	}

	if (boot.error) observed.error = boot.error;
	else if ("manifest" in committed && committed.manifest.runtimes.hermes?.webapp) {
		const reason = hermesWebappDiagnostic(paths);
		if (appliedState?.activated["clawdi-hermes-dashboard.service"]) {
			const issue = hermesWebappIssue(paths) ?? "bundle_missing";
			const detail = reason && reason !== issue ? `, ${reason}` : "";
			observed.error = `Hermes Webapp unavailable (${issue}${detail}), using the legacy dashboard`;
		} else if (reason) {
			observed.error = `Hermes Webapp update pending (${reason})`;
		}
	}
	const convergeError = runtimeConvergeError(watchStatus);
	if (convergeError) observed.convergeError = convergeError;
	return observed;
}

function watchStatusRevision(
	value: JsonRecord | null,
	applied: RuntimeAppliedState | null,
	paths: RuntimePaths,
): string {
	if (value === null) return runtimeContentSha256(null);
	const { timestamp: _timestamp, ...semantic } = value;
	if (!egressSnapshotEnabled(paths) && !openClawHotApplyEnabled())
		return runtimeContentSha256(semantic);
	const event = recordValue(semantic.event);
	// Success metadata differs between apply and an unchanged poll. Only remove
	// that metadata after exact authority and explicit successful health checks.
	if (
		applied &&
		event &&
		["applied", "not_modified"].includes(String(event.status)) &&
		event.instanceId === applied.instanceId &&
		event.generation === applied.generation &&
		event.etag === applied.etag &&
		event.sourceRevision === applied.sourceRevision &&
		event.sourcePath === applied.contentIdentity.sourcePath &&
		event.selfReexec === false
	) {
		const {
			status: _status,
			enabledRuntimes: _runtimes,
			cliUpdate,
			systemdUnitsChanged: _units,
			systemdApply,
			convergence,
			...remaining
		} = event;
		const outputs = recordValue(convergence);
		const plugins = recordValue(outputs?.agentPlugins);
		if (
			(!cliUpdate || recordValue(cliUpdate)?.selfReexec === false) &&
			(!systemdApply || recordValue(systemdApply)?.applied === true) &&
			!Object.hasOwn(event, "error") &&
			!Object.hasOwn(event, "errors") &&
			!Object.hasOwn(event, "healthImpact") &&
			!Object.hasOwn(event, "healthAuthority") &&
			(!plugins || !["error", "failed"].includes(String(plugins.status))) &&
			(!outputs || !Object.hasOwn(outputs, "errors"))
		)
			return runtimeContentSha256({ ...semantic, event: { ...remaining, status: "healthy" } });
	}
	return runtimeContentSha256(semantic);
}

function observedUserActivity(
	bootStatus: RuntimeBootStatus | undefined,
	reportedAt: string,
): components["schemas"]["HostedRuntimeObservedUserActivityV1"] | null {
	const enabledRuntimes = [...new Set(bootStatus?.enabledRuntimes ?? [])]
		.filter(
			(runtime): runtime is "hermes" | "openclaw" => runtime === "hermes" || runtime === "openclaw",
		)
		.sort();
	if (enabledRuntimes.length === 0) return null;
	const states = enabledRuntimes.map((runtime) => {
		const state = readRuntimeUserActivityState(runtimeUserActivityStatePath(runtime));
		return state?.agentType === runtime ? state : null;
	});
	const missing = states.includes(null);
	const unknown = states.find((state) => state?.classification === "unknown");
	const known = !missing && unknown === undefined;
	const lastUserInputAt = maxIso(states.map((state) => state?.lastUserInputAt ?? null));
	const observedAt = maxIso(states.map((state) => state?.observedAt ?? reportedAt)) ?? reportedAt;
	const completeAt = minIso(states.map((state) => state?.completeAt ?? null));
	const countCutoff = Date.parse(observedAt) - USER_ACTIVITY_COUNT_MAX_SKEW_MS;
	let recentUserInputCount: number | null = 0;
	for (const state of states) {
		if (
			!state ||
			Date.parse(state.observedAt) < countCutoff ||
			state.recentUserInputCount === null
		) {
			recentUserInputCount = null;
			break;
		}
		recentUserInputCount += state.recentUserInputCount;
	}
	const classification = known
		? lastUserInputAt
			? "known_last_user_input"
			: "known_no_user_input"
		: "unknown";
	const error = known
		? undefined
		: (unknown?.error ?? (missing ? "activity_cache_missing" : "activity_scan_incomplete"));
	return {
		schemaVersion: 1,
		classifierVersion: RUNTIME_USER_ACTIVITY_CLASSIFIER_VERSION,
		classification,
		lastUserInputAt,
		recentUserInputCount,
		observedAt,
		completeAt,
		enabledRuntimes,
		...(error ? { error } : {}),
	};
}

function maxIso(values: readonly (string | null)[]): string | null {
	return extremeIso(values, (candidate, current) => candidate > current);
}

function minIso(values: readonly (string | null)[]): string | null {
	return extremeIso(values, (candidate, current) => candidate < current);
}

function extremeIso(
	values: readonly (string | null)[],
	prefer: (candidate: number, current: number) => boolean,
): string | null {
	let selected: number | null = null;
	for (const value of values) {
		if (!value) continue;
		const candidate = new Date(value).getTime();
		if (!Number.isNaN(candidate) && (selected === null || prefer(candidate, selected))) {
			selected = candidate;
		}
	}
	return selected === null ? null : new Date(selected).toISOString();
}

function readJsonRecord(path: string): JsonRecord | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as JsonRecord;
	} catch {
		return null;
	}
}

function observedStatus(
	bootStatus: RuntimeBootStatus | undefined,
	watchStatus: JsonRecord | null,
	systemd: HostedRuntimeObservedSystemd | null,
	providers: HostedRuntimeObservedProviders | null,
	applied: RuntimeAppliedState | null,
): ObservedStatus {
	const watchEvent = recordValue(watchStatus?.event);
	if (bootStatus?.status === "error") return "error";
	if (systemd?.status === "error") return "error";
	if (providers && Object.values(providers).some((provider) => provider.status === "error")) {
		return "error";
	}
	if (
		watchEvent?.status === "error" &&
		(!applied ||
			(watchEvent.healthImpact !== "resource_projection" &&
				!manifestTransportIsDiagnostic(watchEvent, applied, bootStatus)))
	) {
		return "error";
	}
	if (!applied) return "unknown";
	if (systemd && systemdReadinessStatus(systemd.units) === "unknown") return "unknown";
	if (watchEvent?.status === "applied" || watchEvent?.status === "not_modified") return "ok";
	if (bootStatus?.status === "ok") return "ok";
	return "unknown";
}

function manifestTransportIsDiagnostic(
	event: JsonRecord,
	applied: RuntimeAppliedState,
	boot: RuntimeBootStatus | undefined,
): boolean {
	if (
		event.healthImpact !== "manifest_transport" ||
		event.stage !== "network" ||
		event.mode !== "repair" ||
		boot?.status !== "ok" ||
		boot.instanceId !== applied.instanceId
	)
		return false;
	const authority = recordValue(event.healthAuthority);
	if (!authority) return false;
	const identity = runtimeApplyIdentitySchema.safeParse({
		generation: authority.generation,
		manifestETag: authority.manifestETag,
		applyReceiptId: authority.applyReceiptId,
		bootNonce: authority.bootNonce,
	});
	return (
		identity.success &&
		runtimeApplyIdentitiesEqual(identity.data, runtimeAppliedApplyIdentity(applied)) &&
		authority.instanceId === applied.instanceId &&
		authority.sourceRevision === applied.sourceRevision &&
		authority.etag === applied.etag
	);
}

function summarizeBootStatus(status: RuntimeBootStatus): HostedRuntimeObservedBoot {
	return {
		status: status.status,
		mode: status.mode,
		stage: status.stage,
		timestamp: status.timestamp,
		activeGeneration: status.activeGeneration,
		instanceId: status.instanceId ?? null,
		enabledRuntimes: status.enabledRuntimes,
		errors: status.errors,
	};
}

function runtimeConvergeError(watchStatus: JsonRecord | null): string | null {
	const event = recordValue(watchStatus?.event);
	if (event?.status !== "error") return null;
	return (
		stringValue(event.error) ?? arrayValue(event.errors)[0]?.toString() ?? "runtime watch failed"
	);
}

function observedCli(value: RuntimeCliBootstrapStatus | null): HostedRuntimeObservedCli | null {
	if (!value) return null;
	return {
		status: value.status,
		source: value.source,
		packageSpec: value.packageSpec,
		registry: value.registry,
		activePath: value.activePath,
		activeTarget: value.activeTarget,
		version: value.version,
	};
}

function readProviderObserved(
	paths: RuntimePaths,
	committed: ReturnType<typeof loadCommittedRuntimeManifest>,
): HostedRuntimeObservedProviders | null {
	// Provider diagnostics also describe an incomplete candidate; only `applied`
	// carries authority. Prefer the exact committed snapshot when it is available.
	const candidate = hostedRuntimeBundleV2Schema.safeParse(readJsonRecord(paths.manifestLastGood));
	const providers = recordValue(
		"manifest" in committed
			? committed.manifest.projection?.providers
			: candidate.success
				? candidate.data.manifest.projection?.providers
				: null,
	);
	if (!providers || Object.keys(providers).length === 0) return null;
	const secrets = {
		...("manifest" in committed
			? committed.secretValues
			: (readJsonRecord(paths.managedSecretCacheFile) ?? {})),
		...(readJsonRecord(join(paths.managedSecretRoot, "egress-secrets.json")) ?? {}),
	};
	const observed: HostedRuntimeObservedProviders = {};
	for (const providerId of Object.keys(providers).sort()) {
		const provider = recordValue(providers[providerId]);
		if (!provider) continue;
		const apiKeySecretRef = stringValue(provider.apiKeySecretRef);
		const secretAvailable =
			apiKeySecretRef === null ? null : providerSecretAvailable(secrets, apiKeySecretRef);
		const reasons = providerHealthReasons(provider, secretAvailable);
		observed[providerId] = {
			status: reasons.length > 0 ? "error" : "ok",
			configured: true,
			kind: stringValue(provider.kind),
			baseUrl: stringValue(provider.baseUrl),
			model: stringValue(provider.model),
			models: Array.isArray(provider.models) ? provider.models : undefined,
			apiKeySecretRef,
			secretAvailable,
			reasons,
		};
	}
	return Object.keys(observed).length > 0 ? observed : null;
}

function providerSecretAvailable(secrets: JsonRecord, ref: string): boolean {
	return runtimeSecretValue(secrets, ref) !== null;
}

interface ServingSample {
	serviceReady: boolean;
	componentReady: boolean;
	error?: string;
	integrations?: components["schemas"]["HostedRuntimeObservedIntegrationsV1"];
	runtimeRestart?: components["schemas"]["HostedRuntimeObservedRuntimeRestartV1"];
}

function observationServingSamples(paths: RuntimePaths, applied: RuntimeAppliedState | null) {
	const samples = new Map<string, Promise<ServingSample & { binding: string | null }>>();
	const bindingFor = (unit: string): string | null => {
		try {
			const manager = readComponentServiceState(paths, "user", unit);
			if (!manager) return null;
			const hermes = unit === hermesUiUnit(applied);
			const desiredConfig = componentConfigurationRevision(
				hermes ? "hermes-ui" : "openclaw-ui",
				paths,
				applied?.activated[unit],
				unit,
			);
			if (unit === "hermes-gateway.service") return runtimeContentSha256([manager, desiredConfig]);
			const nativeConfig = readFileSync(
				join(paths.userHome, hermes ? ".hermes/config.yaml" : ".openclaw/openclaw.json"),
				"utf8",
			);
			return runtimeContentSha256([manager, nativeConfig, desiredConfig]);
		} catch {
			return null;
		}
	};
	const read = async (unit: string): Promise<ServingSample> => {
		if (unit !== "openclaw-gateway.service" && unit !== hermesUiUnit(applied))
			return { serviceReady: true, componentReady: true };
		let pending = samples.get(unit);
		if (!pending) {
			pending = (async () => {
				const binding = bindingFor(unit);
				if (!binding) return { binding, serviceReady: false, componentReady: false };
				let componentReady: boolean | undefined;
				let error: string | undefined;
				let integrations: ServingSample["integrations"];
				let runtimeRestart: ServingSample["runtimeRestart"];
				const serviceReady = await runtimeServiceIsReady(unit, paths, {
					onComponentReady: (ready) => {
						componentReady = ready;
					},
					onFailure: (reason) => {
						error = reason;
					},
					onIntegrations: (value) => {
						integrations = value;
					},
					onRuntimeRestart: (value) => {
						runtimeRestart = value;
					},
				});
				return {
					binding,
					serviceReady,
					componentReady: componentReady ?? serviceReady,
					error,
					integrations,
					runtimeRestart,
				};
			})();
			samples.set(unit, pending);
		}
		const sample = await pending;
		// Revalidate on every consumer, including after any intervening scans.
		// A changed invocation/configuration invalidates even a successful sample;
		// failures are also shared, never retried within this observation.
		if (!sample.binding || bindingFor(unit) !== sample.binding) {
			profileRuntimeStep("observation.discard.service-binding", () => null);
			sample.binding = null;
			sample.serviceReady = false;
			sample.componentReady = false;
			sample.integrations = undefined;
			sample.runtimeRestart = undefined;
			sample.error = "Runtime readiness sample: invocation or configuration changed or unavailable";
		}
		return sample;
	};
	return { read, has: (unit: string) => samples.has(unit) };
}

async function readSystemdObserved(
	paths: RuntimePaths,
	appliedState: RuntimeAppliedState | null,
	enabledRuntimes: readonly string[],
	servingSamples: ReturnType<typeof observationServingSamples>,
): Promise<HostedRuntimeObservedSystemd | null> {
	const systemUnits = systemdUnitStatuses(
		"system",
		managedSystemdUnitNames(paths.systemdSystemRoot),
		paths,
	);
	// The applied receipt survives missing unit files; directory discovery alone fails open.
	const requiredUserUnits = Object.keys(appliedState?.activated ?? {}).filter((unit) =>
		[
			"openclaw-gateway.service",
			"hermes-gateway.service",
			"clawdi-hermes-dashboard.service",
		].includes(unit),
	);
	// Older receipts may lack activation inventory. Boot selection still requires native services.
	if (requiredUserUnits.length === 0) {
		if (enabledRuntimes.includes("openclaw")) requiredUserUnits.push("openclaw-gateway.service");
		if (enabledRuntimes.includes("hermes"))
			requiredUserUnits.push("hermes-gateway.service", "clawdi-hermes-dashboard.service");
	}

	const userUnits = systemdUnitStatuses(
		"user",
		[...new Set([...managedSystemdUnitNames(paths.systemdUserRoot), ...requiredUserUnits])].sort(),
		paths,
	);
	await Promise.all(
		userUnits.map(async (unit) => {
			if (unit.status !== "ok") return;
			const sample = await servingSamples.read(unit.name);
			if (!sample.serviceReady) {
				unit.status = "unknown";
				unit.error = sample.error ?? "Runtime service readiness is not established";
			}
		}),
	);
	const allUnits = [...systemUnits, ...userUnits];
	if (allUnits.length === 0) return null;
	return {
		status: systemdUnitsStatus(allUnits),
		unitCount: allUnits.length,
		units: allUnits,
	};
}

function representativeSystemdUnits(
	systemUnits: HostedRuntimeObservedSystemdUnit[],
	userUnits: HostedRuntimeObservedSystemdUnit[],
): HostedRuntimeObservedSystemdUnit[] {
	const reservedForUser = Math.min(userUnits.length, SYSTEMD_OBSERVED_UNIT_LIMIT / 2);
	const systemLimit = Math.min(systemUnits.length, SYSTEMD_OBSERVED_UNIT_LIMIT - reservedForUser);
	const userLimit = Math.min(userUnits.length, SYSTEMD_OBSERVED_UNIT_LIMIT - systemLimit);
	return [...systemUnits.slice(0, systemLimit), ...userUnits.slice(0, userLimit)];
}

function managedSystemdUnitNames(root: string): string[] {
	return [...new Set(managedRuntimeSystemdUnitEntries(root).map((entry) => entry.unitName))].sort();
}

export function readComponentServiceState(
	paths: RuntimePaths,
	scope: "system" | "user",
	unit: string,
): ComponentServiceState | null {
	const invocationId = readComponentInvocation(paths, scope, unit);
	if (!invocationId) return null;
	const args = ["cat", "--no-pager", unit];
	const config = scope === "system" ? runSystemctl(args) : runRuntimeUserSystemctl(paths, args);
	if (
		config.exitCode !== 0 ||
		!config.output ||
		readComponentInvocation(paths, scope, unit) !== invocationId
	)
		return null;
	// systemctl owns effective fragment/drop-in precedence. Its cat output has no
	// per-process timestamps and includes overrides outside Clawdi's unit root.
	return { invocationId, configurationRevision: runtimeContentSha256(config.output) };
}

/** A component receipt is bound to one fully loaded, idle service invocation. */
export function readComponentInvocation(
	paths: RuntimePaths,
	scope: "system" | "user",
	unit: string,
): string | null {
	const args = [
		"show",
		"--all",
		unit,
		"--property=InvocationID",
		"--property=LoadState",
		"--property=ActiveState",
		"--property=NeedDaemonReload",
		"--property=Job",
	];
	const result = scope === "system" ? runSystemctl(args) : runRuntimeUserSystemctl(paths, args);
	const fields = parseSystemctlShow(result.output);
	return result.exitCode === 0 &&
		fields.LoadState === "loaded" &&
		fields.ActiveState === "active" &&
		fields.NeedDaemonReload === "no" &&
		fields.Job === "" &&
		/^[a-f0-9]{32}$/.test(fields.InvocationID ?? "") &&
		fields.InvocationID !== "0".repeat(32)
		? fields.InvocationID
		: null;
}

// Manager output is joined by its explicit unit ID, never output order. A
// failed or incomplete batch falls back to independent reads, preserving peer
// health and missing-unit/error semantics.
function systemdUnitStatuses(
	scope: "system" | "user",
	units: string[],
	paths: RuntimePaths,
): HostedRuntimeObservedSystemdUnit[] {
	if ((!egressSnapshotEnabled(paths) && !openClawHotApplyEnabled()) || units.length < 2)
		return units.map((unit) => systemdUnitStatus(scope, unit, paths));
	const args = [
		"show",
		"--all",
		...units,
		"--property=Id",
		"--property=ActiveState",
		"--property=SubState",
		"--property=Result",
		"--property=ExecMainCode",
		"--property=ExecMainStatus",
	];
	const result = scope === "system" ? runSystemctl(args) : runRuntimeUserSystemctl(paths, args);
	const blocks = result.output
		.split(/\r?\n\s*\r?\n/)
		.filter(Boolean)
		.map(parseSystemctlShow);
	const byId = new Map(blocks.map((fields) => [fields.Id, fields]));
	if (
		result.exitCode !== 0 ||
		blocks.length !== units.length ||
		byId.size !== units.length ||
		units.some((unit) => !byId.get(unit)?.ActiveState)
	)
		return units.map((unit) => systemdUnitStatus(scope, unit, paths));
	return units.map((unit) =>
		systemdStatusFromProperties(scope, unit, byId.get(unit) ?? {}, result),
	);
}

function systemdUnitStatus(
	scope: "system" | "user",
	unit: string,
	paths: RuntimePaths,
): HostedRuntimeObservedSystemdUnit {
	const result =
		scope === "system"
			? runSystemctl([
					"show",
					unit,
					"--property=ActiveState",
					"--property=SubState",
					"--property=Result",
					"--property=ExecMainCode",
					"--property=ExecMainStatus",
				])
			: runRuntimeUserSystemctl(paths, [
					"show",
					unit,
					"--property=ActiveState",
					"--property=SubState",
					"--property=Result",
					"--property=ExecMainCode",
					"--property=ExecMainStatus",
				]);
	return systemdStatusFromProperties(scope, unit, parseSystemctlShow(result.output), result);
}

function systemdStatusFromProperties(
	scope: "system" | "user",
	unit: string,
	parsed: Record<string, string>,
	result: { exitCode: number | null; output: string },
): HostedRuntimeObservedSystemdUnit {
	const status = systemdUnitObservedStatus(parsed.ActiveState, result.exitCode);
	return {
		scope,
		name: unit,
		activeState: parsed.ActiveState ?? "unknown",
		subState: parsed.SubState ?? "unknown",
		status,
		error:
			status === "error"
				? systemdFailureEvidence(scope, unit, parsed)
				: result.exitCode === 0
					? null
					: (nonSensitiveFailureEvidence(result.output) ?? "systemctl show failed"),
	};
}

export async function runtimeComponentIsReady(
	component: components["schemas"]["HostedRuntimeObservedComponentV1"]["component"],
	paths: RuntimePaths,
): Promise<boolean> {
	try {
		if (component === "files")
			return (await runtimeReadinessProbe("http://127.0.0.1:9120/health")).status === 200;
		if (component === "hermes-ui") {
			let ready = false;
			await runtimeServiceIsReady(hermesUiUnit(readRuntimeAppliedState(paths)), paths, {
				onComponentReady: (value) => {
					ready = value;
				},
			});
			return ready;
		}
		return runtimeServiceIsReady("openclaw-gateway.service", paths);
	} catch {
		return false;
	}
}

function hermesUiExpectedAuthProvider(paths: RuntimePaths): "self-hosted" | null {
	try {
		const config = recordValue(
			parseYaml(readFileSync(join(paths.userHome, ".hermes", "config.yaml"), "utf8")),
		);
		const dashboard = recordValue(config?.dashboard);
		const selfHosted = recordValue(recordValue(dashboard?.oauth)?.self_hosted);
		return selfHosted ? "self-hosted" : null;
	} catch {
		return null;
	}
}

function hermesUiAuthenticationIsReady(status: unknown, expectedProvider: "self-hosted"): boolean {
	const value = recordValue(status);
	const providers = arrayValue(value?.auth_providers);
	return (
		value?.auth_required === true && providers.length === 1 && providers[0] === expectedProvider
	);
}

/** Native service activation precedes application startup; heartbeat health needs both. */
export async function runtimeServiceIsReady(
	unit: string,
	paths: RuntimePaths,
	options: {
		onComponentReady?: (ready: boolean) => void;
		onFailure?: (reason: string) => void;
		onIntegrations?: (
			integrations: components["schemas"]["HostedRuntimeObservedIntegrationsV1"],
		) => void;
		onRuntimeRestart?: (
			runtimeRestart: components["schemas"]["HostedRuntimeObservedRuntimeRestartV1"],
		) => void;
	} = {},
): Promise<boolean> {
	if (
		unit !== "openclaw-gateway.service" &&
		unit !== "clawdi-hermes-dashboard.service" &&
		unit !== "hermes-gateway.service"
	)
		return true;
	try {
		if (unit === "openclaw-gateway.service") {
			// Read the native configuration, not the optional desired-manifest cache.
			const config = recordValue(
				JSON5.parse(readFileSync(join(paths.userHome, ".openclaw", "openclaw.json"), "utf8")),
			);
			let gateway = recordValue(config?.gateway);
			if (
				[config, gateway, recordValue(gateway?.controlUi)].some(
					(value) => value && Object.hasOwn(value, "$include"),
				)
			) {
				// Let the installed native CLI resolve includes; do not implement its config semantics here.
				const command = installedOpenClawCommandPath(paths.userHome);
				if (!command) return false;
				const result = await execRuntimeUserCommand(
					command,
					["config", "get", "gateway", "--json"],
					paths.userHome,
					paths.userHome,
					{
						runtimeUser: runtimeUserName(),
						timeoutMs: 15_000,
						maxBufferBytes: 64 * 1024,
					},
				);
				gateway = recordValue(JSON.parse(result.stdout));
			}
			if (!gateway) return false;
			const port = gateway.port ?? 18789;
			if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
				return false;
			const controlUi = recordValue(gateway.controlUi);
			if (controlUi?.enabled === false) return false;
			const basePath = controlUi?.basePath ?? "";
			if (typeof basePath !== "string") return false;
			const origin = `http://127.0.0.1:${port}`;
			const probe = await runtimeReadinessProbe(`${origin}/readyz`, false, [200, 503]);
			const status = recordValue(JSON.parse(probe.body));
			if (status?.ready === true && probe.status !== 200) return false;
			if (status?.ready !== true) {
				if (
					probe.status !== 503 ||
					status?.ready !== false ||
					!Array.isArray(status.failing) ||
					status.failing.length === 0 ||
					!status.failing.every((failure) => typeof failure === "string") ||
					status.failing.includes("gateway-draining")
				)
					return false;
				// Older gateways aggregate downstream channel health into /readyz.
				// Their native handshake rejects startup but needs no operator scopes.
				const command = installedOpenClawCommandPath(paths.userHome);
				if (!command) return false;
				const result = await execRuntimeUserCommand(
					command,
					["gateway", "status", "--json", "--timeout", String(RUNTIME_READINESS_TIMEOUT_MS)],
					paths.userHome,
					paths.userHome,
					{ runtimeUser: runtimeUserName(), timeoutMs: 15_000, maxBufferBytes: 64 * 1024 },
				);
				const rpc = recordValue(recordValue(JSON.parse(result.stdout))?.rpc);
				if (rpc?.ok !== true || rpc.url !== `ws://127.0.0.1:${port}`) return false;
			}
			// Control UI assets are prepared asynchronously after HTTP startup.
			const uiUrl = new URL(origin);
			uiUrl.pathname = `${basePath.replace(/\/+$/, "")}/`;
			return (await runtimeReadinessProbe(uiUrl.href, true)).status === 200;
		}
		// Both Hermes UI modes serve the same native endpoints on 9119.
		const status = recordValue(await probeHermesStatus());
		const expectedProvider = hermesUiExpectedAuthProvider(paths);
		if (!expectedProvider || !hermesUiAuthenticationIsReady(status, expectedProvider)) {
			profileRuntimeStep("observation.pending.hermes-auth", () => null);
			options.onFailure?.(
				"Hermes dashboard readiness: self-hosted authentication is not established",
			);
			return false;
		}
		const page = await runtimeReadinessProbe("http://127.0.0.1:9119/login");
		const ready = /<!doctype html|<html[\s>]/i.test(page.body);
		// Only the Webapp shares the gateway's lifecycle. Channels can still be connecting.
		const state = status?.gateway_state;
		const shuttingDown =
			unit === "hermes-gateway.service" &&
			(state === "draining" || state === "stopping" || state === "stopped");
		options.onComponentReady?.(ready && !shuttingDown);
		if (!ready) options.onFailure?.("Hermes dashboard readiness: login HTML is not available");
		const config = parseYaml(readFileSync(join(paths.userHome, ".hermes", "config.yaml"), "utf8"));
		const requiredPlatforms = configuredHermesPlatforms(config);
		const nativeState = readJsonRecord(join(paths.userHome, ".hermes", "gateway_state.json"));
		const restartDrain = ready ? hermesRestartDrain(status, nativeState, config) : null;
		const gatewayServing =
			(status?.gateway_running === true && status.gateway_state === "running") ||
			restartDrain !== null;
		if (requiredPlatforms.length) {
			options.onIntegrations?.({
				schemaVersion: 1,
				entries: hermesChannelStates(
					requiredPlatforms,
					gatewayServing ? nativeState : null,
					restartDrain !== null,
				),
			});
		}
		if (!gatewayServing) {
			profileRuntimeStep("observation.pending.hermes-native-gateway", () => null);
			options.onFailure?.("Hermes service readiness: native gateway is not running");
			return false;
		}
		if (requiredPlatforms.length && !restartDrain && !hermesGatewayIsReady(nativeState)) {
			options.onFailure?.(
				"Hermes service readiness: native gateway state is not current or running",
			);
			return false;
		}
		if (restartDrain) options.onRuntimeRestart?.({ schemaVersion: 1, entries: [restartDrain] });
		return ready;
	} catch (error) {
		options.onFailure?.(
			error instanceof RuntimeProbeError
				? error.message
				: "Runtime readiness probe: invalid response or configuration",
		);
		return false;
	}
}

class RuntimeProbeError extends Error {}

async function probeHermesStatus(): Promise<unknown> {
	return JSON.parse((await runtimeReadinessProbe("http://127.0.0.1:9119/api/status")).body);
}

async function runtimeReadinessProbe(
	url: string,
	headersOnly = false,
	acceptedStatuses: readonly number[] = [200],
): Promise<{ status: number; body: string }> {
	let stdout: string;
	try {
		({ stdout } = await execFileAsync(
			"curl",
			[
				"--disable",
				"--noproxy",
				"*",
				"--silent",
				"--max-time",
				String(RUNTIME_READINESS_TIMEOUT_MS / 1_000),
				...(headersOnly ? ["--head", "--output", "/dev/null"] : []),
				"--write-out",
				"\n%{http_code}",
				url,
			],
			{ encoding: "utf8", maxBuffer: 64 * 1024, timeout: RUNTIME_READINESS_TIMEOUT_MS + 500 },
		));
	} catch (error) {
		// Never include curl stderr, response bodies, URLs, or arbitrary exception text.
		const code = error && typeof error === "object" && "code" in error ? error.code : null;
		const reason =
			code === 28
				? `timeout (${RUNTIME_READINESS_TIMEOUT_MS}ms)`
				: code === 7
					? "connection refused"
					: "transport failure";
		throw new RuntimeProbeError(`Runtime readiness probe: ${reason}`);
	}
	const separator = stdout.lastIndexOf("\n");
	const status = Number(stdout.slice(separator + 1));
	if (!acceptedStatuses.includes(status))
		throw new RuntimeProbeError(
			`Runtime readiness probe: HTTP ${Number.isInteger(status) && status >= 100 && status <= 599 ? status : "invalid"}`,
		);
	return { status, body: stdout.slice(0, separator) };
}

function systemdFailureEvidence(
	scope: "system" | "user",
	unit: string,
	properties: Record<string, string>,
): string {
	const journal = runJournalctl([
		"--quiet",
		"--no-pager",
		"--output=cat",
		"--boot=0",
		"--priority=err",
		"--lines=20",
		scope === "system" ? "--unit" : "--user-unit",
		unit,
	]);
	if (journal.exitCode === 0) {
		const firstLine = journal.output.split(/\r?\n/).find((line) => line.trim());
		const evidence = firstLine ? nonSensitiveFailureEvidence(firstLine) : null;
		if (evidence) return evidence;
	}
	return (
		safeFailureEvidence(
			[
				`Result=${properties.Result || "unknown"}`,
				`ExecMainCode=${properties.ExecMainCode || "unknown"}`,
				`ExecMainStatus=${properties.ExecMainStatus || "unknown"}`,
			].join("; "),
		) ?? "Result=unknown; ExecMainCode=unknown; ExecMainStatus=unknown"
	);
}

function safeFailureEvidence(value: string): string | null {
	const line = sanitizeMetadata(value).replace(/\s+/g, " ").trim();
	return line ? safeTruncate(line, SYSTEMD_FAILURE_EVIDENCE_MAX_LENGTH) : null;
}

function nonSensitiveFailureEvidence(value: string): string | null {
	const evidence = safeFailureEvidence(value);
	return evidence && !SENSITIVE_FAILURE_EVIDENCE.test(evidence) ? evidence : null;
}

function runSystemctl(args: string[]): { exitCode: number | null; output: string } {
	const result = spawnSync(systemctlPath(), args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024,
		timeout: SYSTEMD_STATUS_TIMEOUT_MS,
	});
	return {
		exitCode: result.status,
		output: [result.stdout, result.stderr, result.error?.message].filter(Boolean).join("\n").trim(),
	};
}

function runJournalctl(args: string[]): { exitCode: number | null; output: string } {
	const result = spawnSync("journalctl", args, {
		encoding: "utf8",
		env: process.env,
		maxBuffer: 64 * 1024,
		timeout: SYSTEMD_STATUS_TIMEOUT_MS,
	});
	return {
		exitCode: result.status,
		output: [result.stdout, result.stderr, result.error?.message].filter(Boolean).join("\n").trim(),
	};
}

function runRuntimeUserSystemctl(
	paths: RuntimePaths,
	args: string[],
): { exitCode: number | null; output: string } {
	const runtimeUser = runtimeUserName();
	try {
		const result = spawnRuntimeUserCommand(
			systemctlPath(),
			["--user", ...args],
			paths.userHome,
			paths.userHome,
			{
				runtimeUser,
				maxBufferBytes: 64 * 1024,
				timeoutMs: SYSTEMD_STATUS_TIMEOUT_MS,
			},
		);
		return {
			exitCode: result.status,
			output: [result.stdout, result.stderr, result.error?.message]
				.filter(Boolean)
				.join("\n")
				.trim(),
		};
	} catch (error) {
		return {
			exitCode: 1,
			output: toErrorMessage(error),
		};
	}
}

function systemdUnitsStatus(units: HostedRuntimeObservedSystemdUnit[]): ObservedStatus {
	if (units.some((unit) => unit.status === "error")) return "error";
	if (units.some((unit) => unit.status === "unknown")) return "unknown";
	return "ok";
}

function systemdReadinessStatus(units: HostedRuntimeObservedSystemdUnit[]): ObservedStatus {
	return systemdUnitsStatus(units.filter((unit) => !isRuntimeWatchRestartTransition(unit)));
}

function isRuntimeWatchRestartTransition(unit: HostedRuntimeObservedSystemdUnit): boolean {
	return (
		unit.scope === "system" &&
		unit.name === "clawdi-runtime-watch.service" &&
		unit.activeState === "activating" &&
		unit.subState === "auto-restart" &&
		unit.status === "unknown" &&
		unit.error === null
	);
}

function systemdUnitObservedStatus(
	activeState: string | undefined,
	exitCode: number | null,
): ObservedStatus {
	if (activeState === "failed" || activeState === "deactivating") return "error";
	if (exitCode !== 0) return "unknown";
	if (activeState === "active") return "ok";
	return "unknown";
}

function recordValue(value: unknown): JsonRecord | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as JsonRecord;
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}
