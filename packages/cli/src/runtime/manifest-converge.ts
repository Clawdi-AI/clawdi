import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../serve/log";
import {
	type RuntimeMcpConflict,
	type RuntimeProviderConflict,
	readRuntimeAppliedState,
	runtimeMcpConflicts,
	runtimeServiceWithdrawals,
} from "./applied-state";
import {
	applyHostedHermesAiProviderProjection,
	buildOpenClawHostedProviderPatch,
} from "./catalog-provider-config";
import { removeHostedCliPathExposure } from "./cli-update";
import {
	type PreparedConnectionProviderTransfers,
	prepareConnectionProviderTransfers,
	validateConnectionProviderEnvironments,
} from "./connection-provider-config";
import { buildEgressProfileBundle, hasEnabledEgressProfiles } from "./egress-profiles";
import { egressSnapshotEnabled, publishClaimedEgressSnapshot } from "./egress-snapshot";
import {
	ensureFileBrowserCompanion,
	gcFileBrowserCompanionCandidates,
	probeFileBrowserReadiness,
} from "./file-browser-companion";
import {
	beginHermesConfigTransaction,
	commitHermesConfigTransaction,
	getHermesRawConfigValue,
	type HermesConfigTransaction,
} from "./hermes-config";
import {
	acknowledgeHermesManagedEnvironment,
	hermesManagedProfileEnvironment,
	reconcileHermesManagedEnvironment,
} from "./hermes-managed-env";
import { writeHostedAgentPluginReceipt } from "./hosted-agent-plugin-package";
import {
	type HostedAgentPluginTransaction,
	hostedAgentPluginCommands,
} from "./hosted-agent-plugin-runtime";
import {
	createOpenClawHostedContext,
	repairHostedOpenClawWorkspace,
	resolveHostedOpenClawWorkspace,
} from "./hosted-openclaw-context";
import {
	customProviderConnections,
	hostedProviderConfiguration,
	hostedProviderEnvironment,
} from "./hosted-provider-resolution";
import { assertHostedRuntimeContract } from "./hosted-runtime-contract";
import type { HostedSkillEvidence } from "./hosted-skill-evidence";
import { reconcileManagedBaileysCompatibility } from "./managed-baileys-compat";
import { managedHermesWhatsAppAuthDir } from "./managed-channel-reconciliation";
import {
	applyHostedChannelProjection,
	type ChannelPluginInstallResult,
	installHostedChannelProjectionDependencies,
	materializeHostedChannelCredentials,
	repairHermesChannelEnablement,
} from "./manifest-channels";
import {
	AGENT_PLUGIN_INSTALLATIONS_UNSUPPORTED_ERROR,
	hasUnsupportedAgentPluginInstallations,
} from "./manifest-contract";
import {
	clearEgressAddon,
	clearEgressProfileBundle,
	ensureRuntimeUserCliStateRoot,
	makeEgressIdentityPrivateDir,
	requireV2EgressEngineReady,
	writeEgressAddon,
	writeEgressProfileBundle,
	writeTransparentEgressEnvFile,
} from "./manifest-egress";
import {
	observeRuntimeInstall,
	planRuntimeInstallObservation,
	type RuntimeInstallObservation,
	runtimeCommandPath,
} from "./manifest-install";
import { applyHostedMcpProjections, reconcileHostedHermesProfileMcp } from "./manifest-mcp";
import {
	discoverOpenClawManagedProviderAuthAgentDirs,
	ensureHostedOpenClawProviderAuthCapability,
	openClawSupportsOwnerBrowserBootstrap,
	reconcileHostedRuntimeOAuthCredentials,
} from "./manifest-oauth";
import {
	managedWhatsAppCompatibilityRuntime,
	planHostedAgentPluginConvergence,
	planRuntimeSystemdUserPrograms,
	type RuntimeConvergenceOptions,
	resolveRuntimeRunConfigs,
	runtimeConvergenceWithoutApply,
	runtimeSecretValues,
	runtimeWorkspaceRoot,
	validateRuntimeProjectionPlan,
} from "./manifest-planning";
import {
	applyHostedAiProviderProjection,
	applyHostedCodexManagedProviderProjection,
	ensureHostedCodexCli,
} from "./manifest-providers";
import { applyHostedRuntimeConfigProjection } from "./manifest-runtime-config";
import {
	removeStaleRuntimeRunConfigs,
	runtimeProgramRevisionForManifest,
	writeDaemonAuthToken,
	writeLiveSyncEnvironmentFiles,
} from "./manifest-runtime-state";
import {
	makeManagedSecretRoot,
	writeEgressSecretFile,
	writeLastGoodManifest,
} from "./manifest-secrets";
import { canonicalJsonEqual, type RuntimeConvergenceResult } from "./manifest-shared";
import {
	type HostedSkillGuardRefusal,
	reconcileHostedSkillProjection,
} from "./manifest-skills-apply";
import { loadCommittedRuntimeManifest, type RuntimeManifestLoad } from "./manifest-source";
import { ensureRuntimeMitmproxy } from "./mitmproxy-fetch";
import { gcOpenClawFileSecrets, openClawCredentialGeneration } from "./openclaw-file-secrets";
import {
	beginOpenClawConfigTransaction,
	commitOpenClawConfigTransaction,
} from "./openclaw-provider-config";
import { openClawHotApplyEnabled } from "./openclaw-warm-gateway";
import type { RuntimePaths } from "./paths";
import {
	flushPersistedStepRevisions,
	loadPersistedStepRevisions,
} from "./persisted-step-revisions";
import { profileRuntimeStep } from "./profile";
import { hostedRuntimeProjectionHome } from "./projection-home";
import {
	commitProviderTransfers,
	type ProviderOwnership,
	readProviderOwnership,
	writeProviderOwnership,
} from "./provider-ownership";
import { runtimeRunConfigId, writeRuntimeRunConfig } from "./run-config";
import { runtimeImpactRevision, runtimeProviderRevision } from "./runtime-impact-revision";
import {
	evictPreviousRuntimeNodeCompileCache,
	removeLegacyRuntimeNodeCompileCache,
} from "./runtime-node-compile-cache";
import {
	installOfficialRuntimeService,
	planOfficialRuntimeServices,
	publishRetainedOpenClawEnvironment,
	type RuntimeSystemdStaleFilePlan,
	type RuntimeSystemdUserProgram,
	removeStaleRuntimeSystemdFiles,
	resolveRuntimeSystemdIdentity,
	runtimeSystemdCommonEnvironment,
	runtimeSystemdUserUnitName,
	uninstallStaleOfficialRuntimeServices,
	validateRuntimeSystemdPlan,
	writeRuntimeSidecarSystemdUnit,
	writeRuntimeSystemdState,
} from "./runtime-systemd-reconciliation";
import { executableExists, withRuntimeUserFileAccess } from "./runtime-user-command";
import { runtimeSecretValue } from "./secret-values";
import { ensureRuntimePlatformDirectory } from "./state";
import { SystemdReobservationRequiredError } from "./systemd-transaction";

type RuntimeManifest = RuntimeManifestLoad["manifest"];
type RuntimeEntry = [string, RuntimeManifest["runtimes"][string]];

let lastLoggedHermesNativeEnvConflicts = "";
let lastLoggedManagedLocaleConflicts = "";

interface RuntimeConvergenceContext {
	load: RuntimeManifestLoad;
	manifest: RuntimeManifest;
	paths: RuntimePaths;
	opts: RuntimeConvergenceOptions;
	secretValues: ReturnType<typeof runtimeSecretValues>;
	applyContext: NonNullable<RuntimeManifestLoad["applyContext"]>;
	hostedRuntimeContract: ReturnType<typeof assertHostedRuntimeContract>;
	projectionHome: string;
	openClawContext: ReturnType<typeof createOpenClawHostedContext>;
	hermesConfig: HermesConfigTransaction | null;
	hermesWhatsAppAuthDir: string | null;
	workspaceRoot: string;
	enabledRuntimes: string[];
	generatedAt: string;
	egressProfileBundle: ReturnType<typeof buildEgressProfileBundle>;
	plannedEgressProfileBundlePath: string | null;
	appliedState: ReturnType<typeof readRuntimeAppliedState>;
	previousManifest: RuntimeManifest | null;
	previousProjectedProviderIds: Record<string, string[]>;
	providerOwnership: ProviderOwnership;
	connectionPlans: Record<string, PreparedConnectionProviderTransfers>;
	runtimeEntries: RuntimeEntry[];
	preparedHostedSourcedSkills: NonNullable<
		RuntimeConvergenceOptions["preparedHostedSourcedSkills"]
	>;
	sourcedSkillsPrepared: boolean;
	retainPreviousProjectedProviderIds: () => Record<string, string[]>;
}

interface RuntimeConvergenceState {
	previousOpenClawCredentialGeneration: string[] | null;
	skillEvidence: HostedSkillEvidence[];
	nativeCredentialChangedRuntimes: Set<string>;
	fallbackDashboardAuthChanged: boolean;
	nativeCredentialProviderIds: Record<string, string[]>;
	agentPluginTransaction: HostedAgentPluginTransaction | null;
	agentPluginFailedNames: Set<string>;
	agentPluginMutationAttempted: boolean;
	managedLocaleFiles: string[];
	runConfigs: string[];
	runtimeSystemdUserPrograms: RuntimeSystemdUserProgram[];
	installErrors: string[];
	resourceProjectionErrors: string[];
	providerConflicts: RuntimeProviderConflict[];
	mcpConflicts: RuntimeMcpConflict[];
	skillGuardRefusals: HostedSkillGuardRefusal[];
	hermesNativeEnvConflicts: string[];
	managedLocaleConflicts: string[];
	hermesChannelEnablementRepairs: string[];
	serviceWithdrawals: { runtime: string; service: string }[];
	/** OpenClaw channels whose managed projection is withdrawn for this generation. */
	withdrawnOpenClawChannels: Set<string>;
	projectedProviderIds: Record<string, string[]>;
	observations: Map<string, RuntimeInstallObservation>;
	openClawOwnerBrowserBootstrapSupported: boolean;
	activated: Record<string, string>;
	officialServiceCommandRevisions: Record<string, string>;
	staleSystemdFiles: RuntimeSystemdStaleFilePlan;
}

function officialServiceCommandRevision(
	context: RuntimeConvergenceContext,
	runtime: string,
): string | null {
	const unitName =
		runtime === "openclaw"
			? "openclaw-gateway.service"
			: runtime === "hermes"
				? "hermes-gateway.service"
				: null;
	return unitName
		? (context.appliedState?.officialServiceCommandRevisions?.[unitName] ?? null)
		: null;
}

function runtimeProbeRevision(context: RuntimeConvergenceContext, runtime: string): string {
	return runtimeImpactRevision({
		provider: runtimeProviderRevision(context.manifest, runtime),
		officialServiceCommand: officialServiceCommandRevision(context, runtime),
	});
}

interface RuntimeConvergencePlan {
	openClawWorkspaceRoot: string | null;
}

function resolveOpenClawWorkspaceForConvergence(
	home: string,
	repairInvalidConfig: boolean,
): string {
	try {
		return resolveHostedOpenClawWorkspace(home);
	} catch (error) {
		if (!repairInvalidConfig || !repairHostedOpenClawWorkspace(home, error)) throw error;
		return resolveHostedOpenClawWorkspace(home);
	}
}

function initializeRuntimeConvergence(
	load: RuntimeManifestLoad,
	paths: RuntimePaths,
	opts: RuntimeConvergenceOptions,
): { context: RuntimeConvergenceContext; state: RuntimeConvergenceState } {
	const manifest = { ...load.manifest, runtimes: { ...load.manifest.runtimes } };
	if (manifest.runtimes.hermes?.webapp) manifest.runtimes.hermes = { ...manifest.runtimes.hermes };
	if (
		hasUnsupportedAgentPluginInstallations(manifest) &&
		!opts.preparedHostedAgentPlugins &&
		!opts.resourcePreparationFailures?.agentPlugins
	) {
		throw new Error(AGENT_PLUGIN_INSTALLATIONS_UNSUPPORTED_ERROR);
	}
	const secretValues = runtimeSecretValues(load);
	const applyContext = load.applyContext;
	if (!applyContext) {
		throw new Error("runtime manifest convergence requires an explicit apply context");
	}
	const hostedRuntimeContract = assertHostedRuntimeContract(
		paths,
		applyContext,
		opts.hostedRuntimeContract,
	);
	const projectionHome = hostedRuntimeProjectionHome(manifest, paths);
	const openClawContext = createOpenClawHostedContext(manifest, projectionHome);
	const hermesWhatsAppAuthDir = managedHermesWhatsAppAuthDir(manifest, projectionHome);
	if (manifest.companions?.filebrowser) {
		if (!opts.systemdApply) {
			throw new Error("Files companion requires systemd apply and readiness hooks");
		}
	}
	const workspaceRoot = runtimeWorkspaceRoot(manifest, paths);
	const enabledRuntimes = Object.entries(manifest.runtimes)
		.filter(([, runtime]) => runtime.enabled)
		.map(([name]) => name)
		.sort();
	const generatedAt = new Date().toISOString();
	const egressProfileBundle = buildEgressProfileBundle({
		generatedAt,
		generation: manifest.generation,
		instanceId: manifest.instanceId,
		profiles: manifest.egressProfiles,
	});
	const plannedEgressProfileBundlePath = hasEnabledEgressProfiles(egressProfileBundle)
		? paths.egressProfileBundle
		: null;
	const appliedState = readRuntimeAppliedState(paths);
	// Reuse committed content authority, never provider names, to authorize channel removal.
	const committed = appliedState ? loadCommittedRuntimeManifest(paths, applyContext) : null;
	const previousManifest =
		committed &&
		"manifest" in committed &&
		committed.manifest.instanceId === manifest.instanceId &&
		committed.manifest.deploymentId === manifest.deploymentId
			? committed.manifest
			: null;
	const providerOwnership = readProviderOwnership(
		paths,
		manifest.instanceId,
		projectionHome,
		appliedState?.projectedProviderIds ?? {},
	);
	const previousProjectedProviderIds = providerOwnership.providers;
	const retainPreviousProjectedProviderIds = () =>
		Object.fromEntries(
			Object.entries(previousProjectedProviderIds).map(([runtime, providerIds]) => [
				runtime,
				[...providerIds],
			]),
		);
	const runtimeEntries = Object.entries(manifest.runtimes).sort(([a], [b]) => a.localeCompare(b));
	const preparedHostedSourcedSkills = opts.preparedHostedSourcedSkills ?? new Map();
	const sourcedSkillsPrepared = opts.resourcePreparationFailures?.sourcedSkills === undefined;
	const state: RuntimeConvergenceState = {
		previousOpenClawCredentialGeneration: null,
		skillEvidence: [],
		nativeCredentialChangedRuntimes: new Set(),
		fallbackDashboardAuthChanged: false,
		nativeCredentialProviderIds: {},
		agentPluginTransaction: null,
		agentPluginFailedNames: new Set(),
		agentPluginMutationAttempted: false,
		managedLocaleFiles: [],
		runConfigs: [],
		runtimeSystemdUserPrograms: [],
		installErrors: [],
		resourceProjectionErrors: [],
		providerConflicts: [],
		mcpConflicts: [],
		skillGuardRefusals: [],
		hermesNativeEnvConflicts: [],
		managedLocaleConflicts: [],
		hermesChannelEnablementRepairs: [],
		serviceWithdrawals: [],
		withdrawnOpenClawChannels: new Set(),
		projectedProviderIds: {},
		observations: new Map(),
		openClawOwnerBrowserBootstrapSupported: false,
		activated: {},
		officialServiceCommandRevisions: {},
		staleSystemdFiles: { platformFiles: [], userFiles: [], systemUnits: [], userUnits: [] },
	};
	if (opts.resourcePreparationFailures?.sourcedSkills) {
		state.resourceProjectionErrors.push(opts.resourcePreparationFailures.sourcedSkills);
	}
	if (opts.resourcePreparationFailures?.agentPlugins) {
		state.resourceProjectionErrors.push(opts.resourcePreparationFailures.agentPlugins.error);
		for (const name of opts.resourcePreparationFailures.agentPlugins.installationNames) {
			state.agentPluginFailedNames.add(name);
		}
	}
	return {
		context: {
			load,
			manifest,
			paths,
			opts,
			secretValues,
			applyContext,
			hostedRuntimeContract,
			projectionHome,
			openClawContext,
			hermesConfig: null,
			hermesWhatsAppAuthDir,
			workspaceRoot,
			enabledRuntimes,
			generatedAt,
			egressProfileBundle,
			plannedEgressProfileBundlePath,
			appliedState,
			previousManifest,
			previousProjectedProviderIds,
			providerOwnership,
			connectionPlans: {},
			runtimeEntries,
			preparedHostedSourcedSkills,
			sourcedSkillsPrepared,
			retainPreviousProjectedProviderIds,
		},
		state,
	};
}

function runtimeConvergenceFailure(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	includeAgentPluginFailures = false,
): RuntimeConvergenceResult {
	return runtimeConvergenceWithoutApply({
		load: context.load,
		paths: context.paths,
		workspaceRoot: context.workspaceRoot,
		enabledRuntimes: context.enabledRuntimes,
		installErrors: state.installErrors,
		projectedProviderIds: context.retainPreviousProjectedProviderIds(),
		...(includeAgentPluginFailures
			? { agentPluginFailedNames: [...state.agentPluginFailedNames].sort() }
			: {}),
	});
}

/** Records a withdrawn optional service as committed state plus a non-fatal diagnostic. */
function withdrawRuntimeService(
	state: RuntimeConvergenceState,
	runtime: string,
	service: string,
	error: string,
): void {
	state.serviceWithdrawals.push({ runtime, service });
	state.resourceProjectionErrors.push(`runtime ${runtime} ${service} unavailable: ${error}`);
}

function prepareRuntimeInstallStage(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
): { result: RuntimeConvergenceResult } | null {
	const { projectionHome, runtimeEntries, paths, hostedRuntimeContract } = context;
	for (const [name, runtime] of runtimeEntries) {
		const observation = planRuntimeInstallObservation(
			name,
			runtime,
			projectionHome,
			paths,
			hostedRuntimeContract.identity,
		);
		state.observations.set(name, observation);
		if (observation.error) state.installErrors.push(observation.error);
	}
	if (state.installErrors.length > 0) {
		return { result: runtimeConvergenceFailure(context, state) };
	}
	for (const [name, runtime] of runtimeEntries) {
		const observation = observeRuntimeInstall(
			name,
			runtime,
			projectionHome,
			paths,
			hostedRuntimeContract.identity,
		);
		state.observations.set(name, observation);
		if (observation.error) state.installErrors.push(observation.error);
		for (const [service, error] of Object.entries(observation.serviceErrors ?? {}))
			withdrawRuntimeService(state, name, service, error);
		if (name === "openclaw") context.openClawContext.refreshSdkExports(observation);
		if (name === "openclaw" && observation.enabled && observation.commandPath) {
			state.openClawOwnerBrowserBootstrapSupported = openClawSupportsOwnerBrowserBootstrap(
				context.openClawContext,
				runtimeProbeRevision(context, "openclaw"),
			);
		}
	}
	if (state.installErrors.length > 0) {
		return { result: runtimeConvergenceFailure(context, state) };
	}
	return null;
}

function beginRuntimeHermesConfig(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
): HermesConfigTransaction | null {
	const command =
		state.observations.get("hermes")?.commandPath ??
		runtimeCommandPath("hermes", context.projectionHome);
	if (!command || !executableExists(command)) return null;
	return beginHermesConfigTransaction({
		command,
		home: context.projectionHome,
		cwd: context.projectionHome,
	});
}

function prepareRuntimeConvergencePlan(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
): { plan: RuntimeConvergencePlan } | { result: RuntimeConvergenceResult } {
	const {
		manifest,
		paths,
		projectionHome,
		secretValues,
		previousProjectedProviderIds,
		hermesWhatsAppAuthDir,
		hermesConfig,
		workspaceRoot,
		generatedAt,
		plannedEgressProfileBundlePath,
	} = context;
	const openClawCommand = runtimeCommandPath("openclaw", projectionHome);
	const shouldResolveOpenClawWorkspace =
		manifest.runtimes.openclaw?.enabled === true ||
		Boolean(openClawCommand && executableExists(openClawCommand));
	const plannedRuntimePrograms = planRuntimeSystemdUserPrograms({
		manifest,
		paths,
		workspaceRoot,
		generatedAt,
		secretValues,
		observations: state.observations,
		egressProfileBundlePath: plannedEgressProfileBundlePath,
		// The environment needs the authoritative CA path, not a running sidecar.
		egress: plannedEgressProfileBundlePath ? { systemCaBundle: paths.egressSystemCaFile } : null,
	});
	try {
		validateRuntimeSystemdPlan(plannedRuntimePrograms);
		const openClawProgram = plannedRuntimePrograms.find(
			(program) => program.runtime === "openclaw" && !program.service,
		);
		const observation = state.observations.get("openclaw");
		if (openClawProgram && observation) {
			publishRetainedOpenClawEnvironment({
				program: openClawProgram,
				paths,
				manifest,
				secretValues,
				commonEnvironment: runtimeSystemdCommonEnvironment(paths),
				providerProjectionRevisions: {},
				runtimeRevision: (desired, runtime, secrets, providerRevision) =>
					runtimeProgramRevisionForManifest(
						desired,
						runtime,
						secrets,
						providerRevision,
						hermesWhatsAppAuthDir,
						state.openClawOwnerBrowserBootstrapSupported,
					),
			});
		}
	} catch (error) {
		state.installErrors.push(error instanceof Error ? error.message : String(error));
		return { result: runtimeConvergenceFailure(context, state) };
	}
	const openClawWorkspaceRoot = shouldResolveOpenClawWorkspace
		? resolveOpenClawWorkspaceForConvergence(projectionHome, true)
		: null;
	validateRuntimeProjectionPlan({
		manifest,
		paths,
		openClawWorkspaceRoot,
		secretValues,
		observations: state.observations,
		previousProjectedProviderIds,
		hermesWhatsAppAuthDir,
		hermesConfig,
		openClawOwnerBrowserBootstrapSupported: state.openClawOwnerBrowserBootstrapSupported,
	});
	return {
		plan: {
			openClawWorkspaceRoot,
		},
	};
}

function prepareRuntimeApplyDependencies(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
): Record<string, string> | null {
	const {
		manifest,
		paths,
		opts,
		secretValues,
		hostedRuntimeContract,
		projectionHome,
		openClawContext,
		workspaceRoot,
		runtimeEntries,
	} = context;
	ensureFileBrowserCompanion(manifest, paths, opts.fileBrowserInstallOptions);
	let codexCli: Record<string, string> | null = null;
	withRuntimeUserFileAccess(() => {
		const openClawObservation = state.observations.get("openclaw");
		if (openClawObservation) {
			try {
				ensureHostedOpenClawProviderAuthCapability({
					manifest,
					secretValues,
					context: openClawContext,
					revision: runtimeProbeRevision(context, "openclaw"),
				});
			} catch (error) {
				state.installErrors.push(
					`runtime openclaw credential capability check failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		if (state.installErrors.length > 0) throw new Error(state.installErrors.join("; "));
		const managedOpenClawObservation = state.observations.get("openclaw");
		if (managedOpenClawObservation && openClawContext.managedApiKeyProjection) {
			openClawContext.agentDirs.managed = discoverOpenClawManagedProviderAuthAgentDirs(
				openClawContext,
				runtimeProbeRevision(context, "openclaw"),
			);
		}
		if (opts.preparedHostedAgentPlugins) {
			const commands = hostedAgentPluginCommands(projectionHome);
			let planned: ReturnType<typeof planHostedAgentPluginConvergence>;
			try {
				planned = planHostedAgentPluginConvergence({
					prepared: opts.preparedHostedAgentPlugins,
					home: projectionHome,
					commands,
					...(opts.hostedAgentPluginCommandRunner
						? { runner: opts.hostedAgentPluginCommandRunner }
						: {}),
					refreshCachedRuntimeProbes: opts.refreshCachedRuntimeProbes,
				});
			} catch (error) {
				for (const name of opts.preparedHostedAgentPlugins.desired.keys()) {
					state.agentPluginFailedNames.add(name);
				}
				state.resourceProjectionErrors.push(
					`runtime Agent Plugin projection planning failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				planned = { transaction: null };
			}
			state.agentPluginTransaction = planned.transaction;
			if (state.agentPluginTransaction?.hasMutations && !opts.systemdApply) {
				throw new Error("Agent Plugin mutations require systemd activation and readiness");
			}
		}

		if (manifest.projection?.terminalTooling?.codex) {
			try {
				codexCli = ensureHostedCodexCli(paths);
			} catch (error) {
				state.installErrors.push(
					`runtime codex setup failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		let openClawChannelPlugins: ChannelPluginInstallResult = { installPaths: {}, failures: {} };
		for (const [name] of runtimeEntries) {
			const observation = state.observations.get(name);
			if (!observation) throw new Error(`runtime ${name} install observation is missing`);
			try {
				const plugins = installHostedChannelProjectionDependencies(
					name,
					observation,
					manifest,
					projectionHome,
					paths.userHome,
				);
				if (name === "openclaw") openClawChannelPlugins = plugins;
				// OpenClaw keeps a configured channel whose plugin is missing as a warning, so
				// the channel stays projected and a later convergence retries the install.
				for (const [channel, error] of Object.entries(plugins.failures)) {
					state.resourceProjectionErrors.push(
						`runtime ${name} ${channel} channel plugin install failed: ${error}`,
					);
				}
			} catch (error) {
				state.installErrors.push(
					`runtime ${name} channel plugin install failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		const managedWhatsAppRuntime = managedWhatsAppCompatibilityRuntime(manifest);
		if (managedWhatsAppRuntime === "openclaw" && openClawChannelPlugins.failures.whatsapp) {
			// Without a verified plugin install the patched Baileys cannot be located or proven,
			// and managed auth must not be projected onto an unverified socket.
			state.withdrawnOpenClawChannels.add("whatsapp");
		} else {
			try {
				const observation = managedWhatsAppRuntime
					? state.observations.get(managedWhatsAppRuntime)
					: undefined;
				if (managedWhatsAppRuntime && !observation?.appRoot) {
					throw new Error(`runtime ${managedWhatsAppRuntime} artifact root is unavailable`);
				}
				const compatibility = reconcileManagedBaileysCompatibility({
					desiredRuntime: managedWhatsAppRuntime,
					home: projectionHome,
					...(observation?.appRoot ? { appRoot: observation.appRoot } : {}),
					...(openClawChannelPlugins.installPaths.whatsapp
						? { openClawPluginRoot: openClawChannelPlugins.installPaths.whatsapp }
						: {}),
				});
				if (compatibility.status === "rollback-refused") {
					throw new Error(compatibility.errors.join(", "));
				}
			} catch (error) {
				const operation = managedWhatsAppRuntime
					? `runtime ${managedWhatsAppRuntime} managed WhatsApp compatibility`
					: "runtime managed WhatsApp compatibility cleanup";
				const message = `${operation} failed: ${
					error instanceof Error ? error.message : String(error)
				}`;
				if (managedWhatsAppRuntime === "openclaw") {
					// Degrade only the OpenClaw managed WhatsApp channel.
					state.withdrawnOpenClawChannels.add("whatsapp");
					state.resourceProjectionErrors.push(message);
				} else {
					state.installErrors.push(message);
				}
			}
		}
		if (state.installErrors.length > 0) throw new Error(state.installErrors.join("; "));
		mkdirSync(workspaceRoot, { recursive: true });
	}, hostedRuntimeContract.identity);
	ensureRuntimeUserCliStateRoot(paths.clawdiHome, hostedRuntimeContract.identity);
	ensureRuntimePlatformDirectory(paths, paths.managedSecretRoot);
	makeManagedSecretRoot(paths.managedSecretRoot);
	ensureRuntimePlatformDirectory(paths, paths.egressRoot, { mode: 0o711 });
	chmodSync(paths.egressRoot, 0o711);
	makeEgressIdentityPrivateDir(paths.egressCaDir);
	ensureRuntimePlatformDirectory(paths, dirname(paths.egressSystemCaFile), { mode: 0o711 });
	chmodSync(dirname(paths.egressSystemCaFile), 0o711);
	return codexCli;
}

interface RuntimeEgressProjection {
	egressProfileBundlePath: ReturnType<typeof writeEgressProfileBundle> | null;
	egressEngine: ReturnType<typeof ensureRuntimeMitmproxy> | null;
	egressAddon: ReturnType<typeof writeEgressAddon> | null;
	daemonAuthTokenFile: ReturnType<typeof writeDaemonAuthToken>;
	egressSecretFile: ReturnType<typeof writeEgressSecretFile>["path"];
	egressSystemdProgram: ReturnType<typeof resolveRuntimeSystemdIdentity>["egressProgram"];
	egressIdentity: ReturnType<typeof resolveRuntimeSystemdIdentity>["identity"];
	egressTransparentEnv: ReturnType<typeof writeTransparentEgressEnvFile>;
	liveSyncEnvironments: ReturnType<typeof writeLiveSyncEnvironmentFiles>;
	writtenRunConfigIds: Set<string>;
	commonSystemdEnvironment: ReturnType<typeof runtimeSystemdCommonEnvironment>;
}

function prepareRuntimeEgressProjection(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
): RuntimeEgressProjection {
	const {
		manifest,
		paths,
		opts,
		secretValues,
		hostedRuntimeContract,
		projectionHome,
		workspaceRoot,
		generatedAt,
		egressProfileBundle,
	} = context;
	const egressProfileBundlePath = hasEnabledEgressProfiles(egressProfileBundle)
		? writeEgressProfileBundle(egressProfileBundle, paths)
		: clearEgressProfileBundle(paths);
	const egressEngine = egressProfileBundlePath
		? ensureRuntimeMitmproxy(manifest.egressEngine, paths, opts.egressEngineEnsureOptions)
		: null;
	requireV2EgressEngineReady(egressProfileBundlePath, egressEngine);
	const egressAddon = egressProfileBundlePath ? writeEgressAddon(paths) : clearEgressAddon(paths);
	const daemonAuthTokenFile = writeDaemonAuthToken(paths, secretValues);
	let liveSyncEnvironments: string[] = [];
	withRuntimeUserFileAccess(() => {
		try {
			materializeHostedChannelCredentials(
				manifest,
				secretValues,
				projectionHome,
				state.withdrawnOpenClawChannels,
			);
		} catch (error) {
			state.installErrors.push(
				`runtime channel credential materialization failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		liveSyncEnvironments = writeLiveSyncEnvironmentFiles(manifest, paths);
	}, hostedRuntimeContract.identity);
	const egressSecretFile = writeEgressSecretFile(manifest, secretValues, paths).path;
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim() || "clawdi";
	const resolvedSystemdIdentity = resolveRuntimeSystemdIdentity({
		paths,
		profileBundlePath: egressProfileBundlePath,
		secretFilePath: egressSecretFile,
		engine: egressEngine,
		addon: egressAddon,
		runtimeIdentity: hostedRuntimeContract.identity,
	});
	const egressSystemdProgram = resolvedSystemdIdentity.egressProgram;
	const egressIdentity = resolvedSystemdIdentity.identity;
	const runtimeUid = egressIdentity?.runtimeUid ?? 0;
	const runtimeGid = egressIdentity?.runtimeGid ?? 0;
	const egressUid = egressIdentity?.egressUid ?? 0;
	const egressGid = egressIdentity?.egressGid ?? 0;
	const egressTransparentEnv = writeTransparentEgressEnvFile({
		program: egressSystemdProgram,
		paths,
		runtimeUser,
		runtimeUid,
		runtimeGid,
		egressUid,
		egressGid,
	});
	const writtenRunConfigIds = new Set<string>();
	state.runtimeSystemdUserPrograms.push(
		...planRuntimeSystemdUserPrograms({
			manifest,
			paths,
			workspaceRoot,
			generatedAt,
			secretValues,
			observations: state.observations,
			egressProfileBundlePath,
			egress: egressSystemdProgram,
		}),
	);
	return {
		egressProfileBundlePath,
		egressEngine,
		egressAddon,
		daemonAuthTokenFile,
		egressSecretFile,
		egressSystemdProgram,
		egressIdentity,
		egressTransparentEnv,
		liveSyncEnvironments,
		writtenRunConfigIds,
		commonSystemdEnvironment: runtimeSystemdCommonEnvironment(paths),
	};
}

function applyRuntimeResourceProjections(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	plan: RuntimeConvergencePlan,
	codexCli: Record<string, string> | null,
): Partial<Record<string, string | null>> {
	const {
		manifest,
		paths,
		secretValues,
		projectionHome,
		openClawContext,
		hermesWhatsAppAuthDir,
		hermesConfig,
		workspaceRoot,
		previousProjectedProviderIds,
		runtimeEntries,
		preparedHostedSourcedSkills,
		sourcedSkillsPrepared,
	} = context;
	// Capability repair and managed auth-target discovery can change the plan;
	// this second validation is an intentional post-repair revalidation.
	validateRuntimeProjectionPlan({
		manifest,
		paths,
		openClawWorkspaceRoot: plan.openClawWorkspaceRoot,
		secretValues,
		observations: state.observations,
		previousProjectedProviderIds,
		hermesWhatsAppAuthDir,
		hermesConfig,
		openClawOwnerBrowserBootstrapSupported: state.openClawOwnerBrowserBootstrapSupported,
	});
	const providerProjectionRevisions: Partial<Record<string, string | null>> = {};
	const pendingProviderIds = { ...previousProjectedProviderIds };
	for (const [name] of runtimeEntries) {
		const observation = state.observations.get(name);
		if (!observation) throw new Error(`runtime ${name} install observation is missing`);
		if (
			(name === "openclaw" || name === "hermes") &&
			observation.enabled &&
			observation.status !== "install_failed" &&
			observation.commandPath &&
			(customProviderConnections(manifest, name).length > 0 ||
				Object.keys(context.providerOwnership.transfers[name] ?? {}).length > 0)
		) {
			const previous = context.providerOwnership.transfers[name] ?? {};
			const prepared = withRuntimeUserFileAccess(
				() =>
					prepareConnectionProviderTransfers({
						runtime: name,
						manifest,
						observation,
						home: projectionHome,
						openClawContext,
						workspaceRoot,
						hermesConfig,
						secretValues,
						ownership: { providers: previous },
					}),
				context.hostedRuntimeContract.identity,
			);
			if (
				Object.entries(previous).some(
					([id, value]) => prepared.providers[id]?.envName !== value.envName,
				)
			)
				throw new Error(
					"Connection transfer cannot remove ownership or change its credential environment",
				);
			for (const [providerId, code] of Object.entries(prepared.conflicts)) {
				// Native configuration wins; everything else in this generation still applies.
				state.providerConflicts.push({ runtime: name, providerId, code });
				console.warn(
					`runtime ${name} provider ${providerId} left to native configuration: ${code}`,
				);
			}
			context.connectionPlans[name] = prepared;
			context.providerOwnership.transfers[name] = prepared.providers;
			previousProjectedProviderIds[name] = (previousProjectedProviderIds[name] ?? []).filter(
				(id) => !Object.hasOwn(prepared.providers, id),
			);
			pendingProviderIds[name] = previousProjectedProviderIds[name];
		}
		if (
			(name === "openclaw" || name === "hermes") &&
			observation.enabled &&
			observation.status !== "install_failed" &&
			observation.commandPath
		) {
			const { catalog } = hostedProviderConfiguration(manifest, name);
			const desired =
				name === "openclaw"
					? buildOpenClawHostedProviderPatch(catalog, []).providerIds
					: applyHostedHermesAiProviderProjection(catalog, [], projectionHome, null, false)
							.providerIds;
			if (desired.some((id) => Object.hasOwn(context.providerOwnership.transfers[name] ?? {}, id)))
				throw new Error("An agent-owned connection cannot return to catalog management");
			pendingProviderIds[name] = [...new Set([...(pendingProviderIds[name] ?? []), ...desired])];
		}
	}
	// Record ownership before either runtime can commit config independently.
	context.providerOwnership.providers = pendingProviderIds;
	writeProviderOwnership(paths, manifest.instanceId, projectionHome, context.providerOwnership);
	try {
		const codexProjection = withRuntimeUserFileAccess(
			() => applyHostedCodexManagedProviderProjection(manifest, projectionHome, codexCli),
			context.hostedRuntimeContract.identity,
		);
		providerProjectionRevisions.codex = codexProjection.revision;
		state.projectedProviderIds.codex = codexProjection.providerIds;
	} catch (error) {
		state.installErrors.push(
			`runtime codex provider projection failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	if (state.installErrors.length > 0) throw new Error(state.installErrors.join("; "));
	try {
		const skills = reconcileHostedSkillProjection({
			manifest,
			observations: state.observations,
			home: projectionHome,
			managedResourceRoot: paths.managedResourceRoot,
			openClawWorkspaceRoot: plan.openClawWorkspaceRoot,
			preparedSourcedSkills: preparedHostedSourcedSkills,
			preparationFailed: !sourcedSkillsPrepared,
			previousEvidence:
				context.appliedState?.instanceId === manifest.instanceId
					? context.appliedState.skillEvidence
					: undefined,
			onEvidence: (evidence) => {
				state.skillEvidence = evidence;
			},
		});
		state.resourceProjectionErrors.push(...skills.errors);
		state.skillGuardRefusals.push(...skills.refusals);
	} catch (error) {
		state.resourceProjectionErrors.push(error instanceof Error ? error.message : String(error));
	}
	try {
		state.mcpConflicts.push(
			...applyHostedMcpProjections(
				manifest,
				paths,
				state.observations,
				workspaceRoot,
				hermesConfig,
			),
		);
	} catch (error) {
		state.installErrors.push(
			`runtime MCP projection failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (state.installErrors.length > 0) throw new Error(state.installErrors.join("; "));

	for (const runtime of ["hermes", "openclaw"] as const) {
		if (Object.hasOwn(manifest.runtimes, runtime)) continue;
		try {
			reconcileHostedRuntimeOAuthCredentials({
				runtime,
				manifest,
				secretValues,
				paths,
				home: projectionHome,
				openClawContext,
				workspaceRoot,
			});
		} catch (error) {
			state.installErrors.push(
				`stale ${runtime} OAuth credential reconciliation failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	if (state.installErrors.length > 0) throw new Error(state.installErrors.join("; "));
	return providerProjectionRevisions;
}

function applyRuntimeEntryProjections(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	plan: RuntimeConvergencePlan,
	egressProjection: RuntimeEgressProjection,
): void {
	const {
		manifest,
		paths,
		secretValues,
		projectionHome,
		openClawContext,
		hermesWhatsAppAuthDir,
		hermesConfig,
		workspaceRoot,
		generatedAt,
		previousProjectedProviderIds,
		runtimeEntries,
	} = context;
	if (!manifest.runtimes.hermes?.enabled || state.observations.get("hermes")?.commandPath) {
		const profileEnvironment = reconcileHermesManagedEnvironment({
			home: projectionHome,
			workspaceRoot,
			desired: hermesManagedProfileEnvironment(manifest, secretValues),
		});
		if (profileEnvironment.changed) state.nativeCredentialChangedRuntimes.add("hermes");
		state.hermesNativeEnvConflicts.push(...profileEnvironment.conflicts);
		const conflictKeys = [...profileEnvironment.conflicts].sort().join(",");
		if (lastLoggedHermesNativeEnvConflicts !== conflictKeys) {
			lastLoggedHermesNativeEnvConflicts = conflictKeys;
			if (profileEnvironment.conflicts.length > 0) {
				log.warn("runtime.hermes.native_env_conflicts", {
					keys: profileEnvironment.conflicts,
				});
			}
		}
	}
	for (const [name, runtime] of runtimeEntries) {
		const observation = state.observations.get(name);
		if (!observation) throw new Error(`runtime ${name} install observation is missing`);

		if (name === "hermes" || name === "openclaw") {
			try {
				reconcileHostedRuntimeOAuthCredentials({
					runtime: name,
					manifest,
					secretValues,
					paths,
					home: projectionHome,
					openClawContext,
					workspaceRoot,
				});
			} catch (error) {
				state.installErrors.push(
					`runtime ${name} OAuth credential reconciliation failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		withRuntimeUserFileAccess(() => {
			if (name === "openclaw" && runtime.enabled && openClawHotApplyEnabled()) {
				const providerEnv = hostedProviderEnvironment(manifest, name);
				const environment = { ...providerEnv.placeholderEnv, ...providerEnv.configEnv };
				for (const [key, ref] of Object.entries({
					...providerEnv.secretEnv,
					...runtime.run?.secretEnv,
				})) {
					const value = runtimeSecretValue(secretValues ?? {}, ref);
					if (!value) throw new Error("OpenClaw credential is unavailable");
					environment[key] = value;
				}
				beginOpenClawConfigTransaction(openClawContext, environment);
			}
			try {
				const localeProjection = applyHostedRuntimeConfigProjection(
					name,
					manifest,
					projectionHome,
					plan.openClawWorkspaceRoot,
					workspaceRoot,
					hermesConfig,
				);
				if (localeProjection.file) state.managedLocaleFiles.push(localeProjection.file);
				if (localeProjection.repaired) {
					log.info("runtime.managed_locale_repaired", {
						runtime: name,
						conflict: localeProjection.repaired,
					});
				}
				if (localeProjection.conflict) {
					state.managedLocaleConflicts.push(`${name}:${localeProjection.conflict}`);
				}
			} catch (error) {
				state.installErrors.push(
					`runtime ${name} config projection failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			try {
				const providerProjection = applyHostedAiProviderProjection(
					name,
					observation,
					manifest,
					secretValues,
					projectionHome,
					openClawContext,
					workspaceRoot,
					previousProjectedProviderIds[name] ?? [],
					state.openClawOwnerBrowserBootstrapSupported,
					hermesConfig,
					runtimeProbeRevision(context, name),
					context.appliedState?.nativeCredentialProviderIds?.[name] ?? [],
					{
						providers: context.providerOwnership.transfers[name] ?? {},
						prepared: context.connectionPlans[name],
					},
				);
				state.projectedProviderIds[name] = providerProjection.providerIds;
				state.nativeCredentialProviderIds[name] =
					providerProjection.nativeCredentialProviderIds ?? [];
				if (providerProjection.nativeCredentialsChanged)
					state.nativeCredentialChangedRuntimes.add(name);
				// Only Hermes reports these. The key stays bound; the owner replaces it
				// or configures the provider inside the agent.
				// Reported through applied state and observation only: self-heal repeats every reconcile.
				for (const providerId of providerProjection.nativeCredentialRejectedIds ?? [])
					state.providerConflicts.push({
						runtime: "hermes",
						providerId,
						code: "native_credential_rejected",
					});
			} catch (error) {
				state.installErrors.push(
					`runtime ${name} provider projection failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			try {
				if (
					name === "hermes" &&
					runtime.enabled &&
					hermesConfig &&
					observation.commandPath &&
					observation.status !== "install_failed"
				) {
					state.hermesChannelEnablementRepairs = repairHermesChannelEnablement(
						hermesConfig,
						manifest,
						secretValues,
					);
				}
				applyHostedChannelProjection(
					name,
					observation,
					manifest,
					projectionHome,
					openClawContext,
					workspaceRoot,
					hermesWhatsAppAuthDir,
					hermesConfig,
					context.previousManifest,
					state.withdrawnOpenClawChannels,
				);
			} catch (error) {
				state.installErrors.push(
					`runtime ${name} channel projection failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			if (state.installErrors.length > 0) {
				openClawContext.configMutationState.transaction = null;
				throw new Error(state.installErrors.join("; "));
			}
		}, context.hostedRuntimeContract.identity);
		if (name === "openclaw") commitOpenClawConfigTransaction(openClawContext, workspaceRoot);
		const resolved = withRuntimeUserFileAccess(
			() =>
				resolveRuntimeRunConfigs({
					manifest,
					paths,
					name,
					runtime,
					observation,
					workspaceRoot,
					generatedAt,
					secretValues,
					egressProfileBundlePath: egressProjection.egressProfileBundlePath,
				}),
			context.hostedRuntimeContract.identity,
		);
		const runConfigPath = writeRuntimeRunConfig(
			resolved.runtime,
			paths,
			context.opts.retainedRunConfigs?.get(runtimeRunConfigId(resolved.runtime.runtime)),
		);
		state.runConfigs.push(runConfigPath);
		egressProjection.writtenRunConfigIds.add(runtimeRunConfigId(resolved.runtime.runtime));
		for (const serviceRunConfig of resolved.services) {
			const serviceRunConfigPath = writeRuntimeRunConfig(
				serviceRunConfig,
				paths,
				context.opts.retainedRunConfigs?.get(
					runtimeRunConfigId(serviceRunConfig.runtime, serviceRunConfig.service),
				),
			);
			state.runConfigs.push(serviceRunConfigPath);
			egressProjection.writtenRunConfigIds.add(
				runtimeRunConfigId(serviceRunConfig.runtime, serviceRunConfig.service),
			);
		}
	}
	const conflictKeys = [...state.managedLocaleConflicts].sort().join(",");
	if (lastLoggedManagedLocaleConflicts !== conflictKeys) {
		lastLoggedManagedLocaleConflicts = conflictKeys;
		if (state.managedLocaleConflicts.length > 0) {
			log.warn("runtime.managed_locale_conflicts", { conflicts: state.managedLocaleConflicts });
		} else {
			log.info("runtime.managed_locale_conflicts_cleared");
		}
	}
}

interface RuntimeActivationPlan {
	removeStaleFiles?: () => void;
	systemdUnits: ReturnType<typeof writeRuntimeSystemdState>;
	officialServicePlan: ReturnType<typeof planOfficialRuntimeServices>;
	publishSystemdUnits: (
		deferredRuntimeUserUnitNames?: readonly string[],
	) => ReturnType<typeof writeRuntimeSystemdState>;
}

function prepareRuntimeActivation(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	egressProjection: RuntimeEgressProjection,
	providerProjectionRevisions: Partial<Record<string, string | null>>,
): RuntimeActivationPlan {
	const { manifest, paths, opts, secretValues, hermesWhatsAppAuthDir, workspaceRoot } = context;
	const officialServicePlan = planOfficialRuntimeServices(
		state.runtimeSystemdUserPrograms,
		paths,
		opts.systemdApply !== undefined || opts.executeOfficialServiceInstallers === true,
	);
	const publishSystemdUnits = (deferredRuntimeUserUnitNames: readonly string[] = []) =>
		writeRuntimeSystemdState({
			runtimePrograms: state.runtimeSystemdUserPrograms,
			egressProgram: egressProjection.egressSystemdProgram,
			egressIdentity: egressProjection.egressIdentity,
			runtimeIdentity: context.hostedRuntimeContract.identity,
			manifest,
			paths,
			workspaceRoot,
			daemonAuthTokenFile: egressProjection.daemonAuthTokenFile,
			secretValues,
			providerProjectionRevisions,
			runtimeRevision: (desired, runtime, secrets, providerRevision) =>
				runtimeProgramRevisionForManifest(
					desired,
					runtime,
					secrets,
					providerRevision,
					hermesWhatsAppAuthDir,
					state.openClawOwnerBrowserBootstrapSupported,
				),
			commonEnvironment: egressProjection.commonSystemdEnvironment,
			// OpenClaw 2026.8.1 validates the effective service definition during
			// install. Publish Clawdi's drop-in only after the installer has created
			// the official base unit.
			deferredRuntimeUserUnitNames,
		});
	// Hermes permits its environment before installation and defers startup to activation.
	const deferredUnitNames = officialServicePlan.pending
		.filter((item) => item.program.runtime === "openclaw")
		.map((item) => item.unitName);
	const systemdUnits = publishSystemdUnits(deferredUnitNames);
	if (egressProjection.egressSystemdProgram) publishClaimedEgressSnapshot(paths);
	state.staleSystemdFiles = systemdUnits.staleFiles;
	const removeStaleFiles = () => {
		const errors = removeStaleRuntimeSystemdFiles(state.staleSystemdFiles);
		if (errors.length > 0) throw new Error(errors.join("; "));
	};
	// Preserve the retiring units for the next snapshot if activation defers.
	const transactionalRemoval =
		opts.systemdApply?.transactionalFileRemoval &&
		state.runtimeSystemdUserPrograms.some(
			(program) => runtimeSystemdUserUnitName(program) === "hermes-gateway.service",
		);
	if (!transactionalRemoval) removeStaleFiles();
	// Agent Plugin mutations must precede every native service installer.
	const appliedAgentPluginTransaction = state.agentPluginTransaction;
	if (appliedAgentPluginTransaction?.hasMutations) {
		state.agentPluginMutationAttempted = true;
	}
	try {
		if (appliedAgentPluginTransaction) {
			const receipt = appliedAgentPluginTransaction.apply();
			writeHostedAgentPluginReceipt(receipt, paths);
		}
	} catch (error) {
		for (const name of appliedAgentPluginTransaction?.mutationNames ?? []) {
			state.agentPluginFailedNames.add(name);
		}
		state.resourceProjectionErrors.push(
			`runtime Agent Plugin projection failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		state.agentPluginTransaction = null;
		state.agentPluginMutationAttempted = false;
	}
	return {
		systemdUnits,
		officialServicePlan,
		publishSystemdUnits,
		...(transactionalRemoval ? { removeStaleFiles } : {}),
	};
}

interface RuntimeActivationOutputs {
	manifestLastGood: string | null;
}

function activateRuntimeServices(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	activationPlan: RuntimeActivationPlan,
): RuntimeActivationOutputs {
	const { load, manifest, paths, opts, hostedRuntimeContract } = context;
	const { officialServicePlan, systemdUnits } = activationPlan;
	if (
		officialServicePlan.pending.length > 0 &&
		systemdUnits.egressSidecarActive &&
		opts.systemdApply
	) {
		const prerequisite = opts.systemdApply.activateEgressPrerequisite({
			staleSystemUnits: [],
			staleUserUnits: [],
			invalidatedUserUnits: [],
		});
		if (!prerequisite.applied) {
			throw new Error("transparent-egress system prerequisites did not reach readiness");
		}
	}
	for (const item of officialServicePlan.pending) {
		const error = installOfficialRuntimeService(item, paths, hostedRuntimeContract.identity);
		if (error) throw new Error(error);
		if (!item.serviceRevision) {
			throw new Error(`official ${item.unitName} service revision could not be verified`);
		}
		officialServicePlan.serviceRevisions[item.unitName] = item.serviceRevision;
	}
	if (officialServicePlan.pending.length > 0) {
		activationPlan.systemdUnits = activationPlan.publishSystemdUnits();
	}
	state.officialServiceCommandRevisions = officialServicePlan.serviceRevisions;
	if (opts.systemdApply) {
		const activation = opts.systemdApply.activate({
			removeStaleFiles: activationPlan.removeStaleFiles,
			staleSystemUnits: state.staleSystemdFiles.systemUnits,
			staleUserUnits: state.staleSystemdFiles.userUnits,
			invalidatedUserUnits: [
				...new Set([
					...officialServicePlan.pending.map((item) => item.unitName),
					...state.runtimeSystemdUserPrograms
						.filter(
							(program) =>
								state.nativeCredentialChangedRuntimes.has(program.runtime) ||
								(program.runtime === "hermes" &&
									(state.hermesChannelEnablementRepairs.length > 0 ||
										(program.service === "dashboard" && state.fallbackDashboardAuthChanged))),
						)
						.map(runtimeSystemdUserUnitName),
				]),
			],
		});
		if (!activation.applied) {
			throw new Error("systemd runtime services did not reach required readiness");
		}
		state.activated = activation.activated ?? {};
		probeFileBrowserReadiness(manifest, { probe: opts.fileBrowserReadinessProbe });
		if (state.nativeCredentialChangedRuntimes.has("hermes"))
			acknowledgeHermesManagedEnvironment({
				home: context.projectionHome,
				workspaceRoot: context.workspaceRoot,
			});
	}
	let manifestLastGood: string | null = null;
	if (
		state.installErrors.length === 0 &&
		opts.cacheLastGood !== false &&
		load.sourceBundle !== undefined
	) {
		manifestLastGood = writeLastGoodManifest(load.sourceBundle, paths, load.secretValues, manifest);
	}
	return { manifestLastGood };
}

function buildRuntimeConvergenceResult(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	egressProjection: RuntimeEgressProjection,
	activationPlan: RuntimeActivationPlan,
	activationOutputs: RuntimeActivationOutputs,
): RuntimeConvergenceResult {
	const { load, manifest, paths, workspaceRoot, enabledRuntimes } = context;
	return {
		manifest,
		source: load.source,
		sourcePath: load.sourcePath,
		offline: load.offline,
		mode: load.offline ? "degraded-offline" : "normal",
		enabledRuntimes,
		installErrors: state.installErrors,
		resourceProjectionErrors: state.resourceProjectionErrors,
		projectedProviderIds: state.projectedProviderIds,
		providerConflicts: state.providerConflicts,
		mcpConflicts: runtimeMcpConflicts(state.mcpConflicts),
		skillGuardRefusals: state.skillGuardRefusals,
		hermesNativeEnvConflicts: state.hermesNativeEnvConflicts,
		managedLocaleConflicts: state.managedLocaleConflicts,
		serviceWithdrawals: runtimeServiceWithdrawals(state.serviceWithdrawals),
		nativeCredentialProviderIds: state.nativeCredentialProviderIds,
		agentPluginFailedNames: [...state.agentPluginFailedNames].sort(),
		outputs: {
			processManager: "systemd",
			workspaceRoot,
			manifestLastGood: activationOutputs.manifestLastGood,
			appliedState: null,
			managedLocaleFiles: state.managedLocaleFiles,
			runConfigs: state.runConfigs,
			systemdSystemUnitRoot: paths.systemdSystemRoot,
			systemdSystemUnits: activationPlan.systemdUnits.systemUnits,
			systemdUserUnitRoot: paths.systemdUserRoot,
			systemdUserUnits: activationPlan.systemdUnits.userUnits,
			egressProfileBundle: egressProjection.egressProfileBundlePath,
			egressSecretFile: egressProjection.egressSecretFile,
			egressEngine: egressProjection.egressEngine,
			egressTransparentEnv: egressProjection.egressTransparentEnv,
			egressAddon: egressProjection.egressAddon?.path ?? null,
			liveSyncEnvironments: egressProjection.liveSyncEnvironments,
			daemonAuthTokenFile: egressProjection.daemonAuthTokenFile,
		},
	};
}

function commitRuntimeConvergence(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	egressProjection: RuntimeEgressProjection,
	convergence: RuntimeConvergenceResult,
): void {
	const { manifest, paths, opts, workspaceRoot } = context;
	if (state.installErrors.length > 0) return;
	opts.commitAuthority?.(convergence, {
		activated: state.activated,
		officialServiceCommandRevisions: state.officialServiceCommandRevisions,
		skillEvidence: state.skillEvidence,
	});
	writeProviderOwnership(paths, manifest.instanceId, context.projectionHome, {
		providers: {
			...context.providerOwnership.providers,
			...Object.fromEntries(
				Object.entries(state.projectedProviderIds).filter(
					([name]) => state.observations.get(name)?.enabled === true,
				),
			),
		},
		transfers: commitProviderTransfers(context.providerOwnership.transfers),
	});
	evictPreviousRuntimeNodeCompileCache(paths);
	if (
		manifest.runtimes.openclaw?.enabled === true &&
		state.previousOpenClawCredentialGeneration !== null
	) {
		const previousGeneration = state.previousOpenClawCredentialGeneration;
		try {
			withRuntimeUserFileAccess(
				() => gcOpenClawFileSecrets(context.projectionHome, previousGeneration),
				context.hostedRuntimeContract.identity,
			);
		} catch {
			console.warn(
				"post-commit OpenClaw credential cleanup deferred: config or file identity unavailable",
			);
		}
	}
	try {
		gcFileBrowserCompanionCandidates(manifest, paths);
	} catch (cleanupError) {
		console.warn(
			`post-commit Files companion candidate cleanup deferred: ${
				cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
			}`,
		);
	}
	try {
		removeStaleRuntimeRunConfigs(egressProjection.writtenRunConfigIds, paths);
	} catch (cleanupError) {
		console.warn(
			`post-commit runtime file cleanup deferred: ${
				cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
			}`,
		);
	}
	for (const cleanupError of uninstallStaleOfficialRuntimeServices({
		paths,
		unitNames: state.staleSystemdFiles.userUnits,
		workspaceRoot,
	})) {
		console.warn(`post-commit official runtime service cleanup deferred: ${cleanupError}`);
	}
}

function runtimeApplyFailure(
	context: RuntimeConvergenceContext,
	state: RuntimeConvergenceState,
	error: unknown,
): RuntimeConvergenceResult {
	if (error instanceof SystemdReobservationRequiredError) {
		state.installErrors.push(error.message);
		return {
			...runtimeConvergenceFailure(context, state),
			deferredReason: "systemd_reobservation_required",
		};
	}
	if (state.agentPluginMutationAttempted) {
		for (const name of state.agentPluginTransaction?.mutationNames ?? []) {
			state.agentPluginFailedNames.add(name);
		}
	}
	state.installErrors.unshift(
		`runtime apply failed: ${error instanceof Error ? error.message : String(error)}`,
	);
	return runtimeConvergenceFailure(context, state, true);
}

export function convergeRuntimeManifest(
	load: RuntimeManifestLoad,
	paths: RuntimePaths,
	opts: RuntimeConvergenceOptions = {},
): RuntimeConvergenceResult {
	const { context, state } = profileRuntimeStep("converge.initialize", () =>
		initializeRuntimeConvergence(load, paths, opts),
	);
	removeLegacyRuntimeNodeCompileCache();
	loadPersistedStepRevisions(paths, openClawHotApplyEnabled() || egressSnapshotEnabled(paths));
	try {
		if (load.manifest.providerHandoffs?.length)
			throw new Error(
				"Provider identity handoff is pending; complete the operator-authorized journal CAS first",
			);
		// Durable connection identity is independent of native capability repair.
		// Reject rebinding before installers or candidate environment files can change.
		for (const runtime of ["openclaw", "hermes"]) {
			if (!context.manifest.runtimes[runtime]?.enabled) continue;
			validateConnectionProviderEnvironments(
				context.manifest,
				runtime,
				context.providerOwnership.transfers[runtime] ?? {},
			);
		}
	} catch (error) {
		return runtimeApplyFailure(context, state, error);
	}
	try {
		// Check existing jobs before changing native installs/config/plugins, not
		// only after publishing the candidate units at activation time.
		opts.systemdApply?.assertIdle?.();
	} catch (error) {
		// No native mutations have started. Preserve setup/inspection failures
		// as errors, without attempting a compensating apply or CLI rollback.
		if (!(error instanceof SystemdReobservationRequiredError)) throw error;
		return runtimeApplyFailure(context, state, error);
	}
	if (context.manifest.runtimes.openclaw?.enabled === true) {
		try {
			state.previousOpenClawCredentialGeneration = withRuntimeUserFileAccess(
				() => openClawCredentialGeneration(context.projectionHome),
				context.hostedRuntimeContract.identity,
			);
		} catch {
			console.warn("OpenClaw credential cleanup deferred: pre-apply config unavailable");
		}
		withRuntimeUserFileAccess(() => {
			for (const path of [
				join(context.projectionHome, ".openclaw"),
				join(context.projectionHome, ".openclaw", "tmp"),
			]) {
				mkdirSync(path, { recursive: true });
				chmodSync(path, 0o700);
			}
		}, context.hostedRuntimeContract.identity);
	}
	removeHostedCliPathExposure(paths);
	const installResult = profileRuntimeStep("converge.install", () =>
		prepareRuntimeInstallStage(context, state),
	);
	if (installResult) return installResult.result;
	context.hermesConfig = profileRuntimeStep("converge.hermes-config", () =>
		beginRuntimeHermesConfig(context, state),
	);
	// A Webapp reset targets the gateway, but during fallback the dashboard owns
	// the OIDC client. Prefer committed identity to retry a failed activation.
	const auth = context.manifest.hermesDashboardAuth;
	if (
		load.manifest.runtimes.hermes?.webapp &&
		context.manifest.runtimes.hermes?.services.dashboard &&
		auth &&
		context.hermesConfig
	) {
		const previousClient =
			context.previousManifest?.hermesDashboardAuth?.clientId ??
			getHermesRawConfigValue(context.hermesConfig, "dashboard.oauth.self_hosted.client_id").value;
		state.fallbackDashboardAuthChanged =
			typeof previousClient === "string" && previousClient !== auth.clientId;
	}
	const planResult = profileRuntimeStep("converge.plan", () =>
		prepareRuntimeConvergencePlan(context, state),
	);
	if ("result" in planResult) return planResult.result;
	const plan = planResult.plan;
	try {
		const codexCli = profileRuntimeStep("converge.dependencies", () =>
			prepareRuntimeApplyDependencies(context, state),
		);
		const egressProjection = profileRuntimeStep("converge.egress", () =>
			prepareRuntimeEgressProjection(context, state),
		);
		if (
			opts.systemdApply?.beginEgressPrerequisite &&
			!readRuntimeAppliedState(paths) &&
			egressProjection.egressSystemdProgram &&
			egressProjection.egressIdentity &&
			state.runtimeSystemdUserPrograms.length > 0
		) {
			writeRuntimeSidecarSystemdUnit({
				program: egressProjection.egressSystemdProgram,
				identity: egressProjection.egressIdentity,
				manifest: context.manifest,
				paths,
				workspaceRoot: context.workspaceRoot,
				commonEnvironment: egressProjection.commonSystemdEnvironment,
			});
			opts.systemdApply.beginEgressPrerequisite();
		}
		const providerProjectionRevisions = profileRuntimeStep("converge.resources", () =>
			applyRuntimeResourceProjections(context, state, plan, codexCli),
		);

		profileRuntimeStep("converge.entries", () =>
			applyRuntimeEntryProjections(context, state, plan, egressProjection),
		);
		if (context.hermesConfig) {
			const hermesConfig = context.hermesConfig;
			const commitResult = withRuntimeUserFileAccess(
				() => commitHermesConfigTransaction(hermesConfig),
				context.hostedRuntimeContract.identity,
			);
			if (commitResult === "conflict") {
				return {
					...runtimeConvergenceFailure(context, state),
					deferredReason: "hermes_config_conflict",
				};
			}
			if (commitResult === "committed") {
				for (const platform of state.hermesChannelEnablementRepairs) {
					log.info("runtime.hermes.channel_enablement_repaired", { platform });
				}
			}
		}
		const profileMcp = profileRuntimeStep("converge.hermes-profile-mcp", () =>
			reconcileHostedHermesProfileMcp(
				context.manifest,
				context.projectionHome,
				state.observations.get("hermes")?.commandPath ??
					runtimeCommandPath("hermes", context.projectionHome),
				context.hermesConfig,
				context.hostedRuntimeContract.identity,
			),
		);
		state.resourceProjectionErrors.push(...profileMcp.errors);
		state.mcpConflicts.push(...profileMcp.conflicts);
		const activationPlan = profileRuntimeStep("converge.activation-plan", () =>
			prepareRuntimeActivation(context, state, egressProjection, providerProjectionRevisions),
		);
		const activationOutputs = profileRuntimeStep("converge.activate", () =>
			activateRuntimeServices(context, state, activationPlan),
		);
		const convergence = buildRuntimeConvergenceResult(
			context,
			state,
			egressProjection,
			activationPlan,
			activationOutputs,
		);
		profileRuntimeStep("converge.commit", () =>
			commitRuntimeConvergence(context, state, egressProjection, convergence),
		);
		if (
			convergence.mcpConflicts?.length &&
			!canonicalJsonEqual(context.appliedState?.mcpConflicts ?? [], convergence.mcpConflicts)
		) {
			log.warn("runtime.mcp.native_conflicts", { conflicts: convergence.mcpConflicts });
		}
		flushPersistedStepRevisions(paths);
		return convergence;
	} catch (error) {
		return runtimeApplyFailure(context, state, error);
	}
}
