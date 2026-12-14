import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { log } from "../serve/log";
import { readRuntimeAppliedState } from "./applied-state";
import { egressSnapshotEnabled } from "./egress-snapshot";
import { hermesWasWarmed } from "./hermes-warm-state";
import { withoutOomProtection } from "./oom-protection";
import { openClawHotApplyEnabled } from "./openclaw-warm-gateway";
import type { getRuntimePaths } from "./paths";
import { profileRuntimeStep } from "./profile";
import { buildRuntimeUserCommand, runtimeUserUid } from "./runtime-user-command";
import {
	managedRuntimeSystemdUnitEntries,
	parseSystemctlShow,
	RUNTIME_SYSTEMD_DROP_IN_FILE,
	systemctlPath,
} from "./systemd";
import {
	readSystemdActivationJournal,
	recordSystemdActivationIntent,
} from "./systemd-activation-journal";
import { runtimeUserName, runtimeUserSystemdEnvironment } from "./systemd-user";

function readFileIfExists(path: string): string | null {
	if (!existsSync(path)) return null;
	return readFileSync(path, "utf-8");
}

export interface SystemdUnitSnapshot {
	system: Map<string, string>;
	user: Map<string, string>;
	/** Full file revisions, including policies that need reload but no activation. */
	reload?: { system: Map<string, string>; user: Map<string, string> };
	/** Released receipt formats for exact revision comparisons during migration. */
	legacy?: readonly { system: Map<string, string>; user: Map<string, string> }[];
	/** Diagnostic revisions only; environment values never leave the reader. */
	files?: {
		system: Map<string, SystemdUnitFileRevisions>;
		user: Map<string, SystemdUnitFileRevisions>;
	};
}

interface SystemdUnitFileRevisions {
	unit: string | null;
	dropIn: string | null;
	environment: string | null;
	environmentKeys: Map<string, string>;
}

type SystemdRuntimeScope = "system" | "user";

interface SystemdUnitManagerState {
	loadState: string;
	activeState: string;
	needDaemonReload: boolean;
	enabled?: boolean;
}

interface CommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

export const RUNTIME_WATCH_SYSTEM_UNIT = "clawdi-runtime-watch.service";
export const RUNTIME_SIDECAR_SYSTEM_UNIT = "clawdi-runtime-sidecar.service";
const NON_TRANSACTIONAL_SYSTEM_UNITS = new Set([RUNTIME_WATCH_SYSTEM_UNIT]);
const SYSTEMD_COMMAND_TIMEOUT_MS = 120_000;

export class SystemdReobservationRequiredError extends Error {
	constructor(
		message = "systemd command timed out; job outcome is unknown and requires fresh observation",
	) {
		super(message);
	}
}

export function shouldRecoverFailedSystemdUnit(input: {
	activeState: string;
	changed: boolean;
	pendingActivation: boolean;
	recoverFailedUnits: boolean;
}): boolean {
	return (
		input.activeState === "failed" &&
		(input.recoverFailedUnits || input.changed || input.pendingActivation)
	);
}

export function readSystemdUnitSnapshot(
	paths: ReturnType<typeof getRuntimePaths>,
): SystemdUnitSnapshot {
	const files = new Map<string, string | null>();
	const read = (path: string): string | null => {
		if (!files.has(path)) files.set(path, readFileIfExists(path));
		return files.get(path) ?? null;
	};
	const reload = {
		system: readManagedSystemdUnits(paths, paths.systemdSystemRoot, undefined, "files", read),
		user: readManagedSystemdUnits(paths, paths.systemdUserRoot, undefined, "files", read),
	};
	const fileRevisions = (root: string, units: Map<string, string>) => {
		const digest = (contents: string | null) =>
			contents === null ? null : createHash("sha256").update(contents).digest("hex");
		return new Map(
			[...units.keys()].map((unit) => {
				const environment = read(join(paths.systemdEnvRoot, `${unit}.env`));
				return [
					unit,
					{
						unit: digest(read(join(root, unit))),
						dropIn: digest(read(join(root, `${unit}.d`, RUNTIME_SYSTEMD_DROP_IN_FILE))),
						environment: digest(environment),
						environmentKeys: new Map(
							Object.entries(parseEnv(environment ?? "")).flatMap(([key, value]) =>
								value === undefined
									? []
									: [[key, createHash("sha256").update(value).digest("hex")] as const],
							),
						),
					},
				] as const;
			}),
		);
	};
	return {
		system: readManagedSystemdUnits(paths, paths.systemdSystemRoot, undefined, "activation", read),
		user: readManagedSystemdUnits(paths, paths.systemdUserRoot, undefined, "activation", read),
		reload,
		files: {
			system: fileRevisions(paths.systemdSystemRoot, reload.system),
			user: fileRevisions(paths.systemdUserRoot, reload.user),
		},
		legacy: [
			// 0.14.101 hashed all bytes, including any already-published OOM block.
			reload,
			{
				system: readManagedSystemdUnits(paths, paths.systemdSystemRoot, undefined, "cli102", read),
				user: readManagedSystemdUnits(paths, paths.systemdUserRoot, undefined, "cli102", read),
			},
			{
				// 0.14.103 through 0.16.16 included official base bytes
				// in the activation fingerprint, but stripped the OOM policy block.
				system: readManagedSystemdUnits(paths, paths.systemdSystemRoot, undefined, "cli103", read),
				user: readManagedSystemdUnits(paths, paths.systemdUserRoot, undefined, "cli103", read),
			},
		],
	};
}

export function assertSystemdRuntimeIdle(
	paths: ReturnType<typeof getRuntimePaths>,
	snapshot: SystemdUnitSnapshot,
): void {
	if (!shouldApplySystemdRuntimeUpdate(paths)) return;
	// First install has no unit inventory yet, but still requires the tools
	// and manager connection before native mutations start.
	if (snapshot.system.size === 0 && snapshot.user.size === 0) {
		systemctl(["show", "--property=Version"]);
	}
	readSystemdRuntimeUnits(paths, "system", [...snapshot.system.keys()]);
	readSystemdRuntimeUnits(paths, "user", [...snapshot.user.keys()]);
}

function systemdUnitFingerprint(
	contents: string,
	environment: string,
	includeOomProtection = false,
): string {
	return createHash("sha256")
		.update(includeOomProtection ? contents : withoutOomProtection(contents))
		.update(environment)
		.digest("hex");
}

function cli102DropInReceiptContents(contents: string): string {
	// Reproduce the released 0.14.102 digest for receipt migration only. New
	// fingerprints retain exact bytes; this is not a systemd directive parser.
	return contents
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"))
		.join("\n");
}

function readManagedSystemdUnits(
	paths: ReturnType<typeof getRuntimePaths>,
	root: string,
	selectedUnits?: ReadonlySet<string>,
	format: "activation" | "files" | "cli102" | "cli103" = "activation",
	read: (path: string) => string | null = readFileIfExists,
): Map<string, string> {
	const units = new Map<string, string>();
	for (const entry of managedRuntimeSystemdUnitEntries(root, read, selectedUnits)) {
		const environment = read(join(paths.systemdEnvRoot, `${entry.unitName}.env`)) ?? "";
		if (entry.kind === "base-unit") {
			const contents = entry.generatedContents ?? read(entry.path);
			if (contents !== null) {
				units.set(
					entry.unitName,
					systemdUnitFingerprint(contents, environment, format === "files"),
				);
			}
			continue;
		}
		const base = read(join(root, entry.unitName)) ?? "";
		let contents: string;
		if (format === "activation") {
			contents = withoutOomProtection(entry.generatedContents);
		} else if (format === "cli102") {
			contents = `${base}\n${cli102DropInReceiptContents(
				withoutOomProtection(entry.generatedContents),
			)}`;
		} else if (format === "cli103") {
			contents = `${base}\n${withoutOomProtection(entry.generatedContents)}`;
		} else {
			contents = `${base}\n${entry.generatedContents}`;
		}
		units.set(entry.unitName, systemdUnitFingerprint(contents, environment, format === "files"));
	}
	return units;
}

export function readSystemdComponentFingerprint(
	paths: ReturnType<typeof getRuntimePaths>,
	scope: "system" | "user",
	unit: string,
): string | null {
	return (
		readManagedSystemdUnits(
			paths,
			scope === "system" ? paths.systemdSystemRoot : paths.systemdUserRoot,
			new Set([unit]),
		).get(unit) ?? null
	);
}

function changedSystemdUnits(
	before: Map<string, string>,
	after: Map<string, string>,
	invalidated: readonly string[] = [],
): { added: string[]; changed: string[]; removed: string[]; present: string[] } {
	const added = new Set<string>();
	const changed = new Set<string>();
	const removed: string[] = [];
	for (const [name, contents] of after) {
		if (!before.has(name)) added.add(name);
		else if (before.get(name) !== contents) changed.add(name);
	}
	for (const name of invalidated) {
		if (before.has(name) && after.has(name)) changed.add(name);
	}
	for (const name of before.keys()) {
		if (!after.has(name)) removed.push(name);
	}
	return {
		added: [...added].sort(),
		changed: [...changed].sort(),
		removed: removed.sort(),
		present: [...after.keys()].sort(),
	};
}

export function withoutStaleSystemdUnits(
	snapshot: SystemdUnitSnapshot,
	staleSystemUnits: readonly string[],
	staleUserUnits: readonly string[],
): SystemdUnitSnapshot {
	const prune = <Value>(revision: { system: Map<string, Value>; user: Map<string, Value> }) => {
		const system = new Map(revision.system);
		const user = new Map(revision.user);
		for (const unit of staleSystemUnits) system.delete(unit);
		for (const unit of staleUserUnits) user.delete(unit);
		return { system, user };
	};
	return {
		...prune(snapshot),
		reload: prune(snapshot.reload ?? snapshot),
		legacy: snapshot.legacy?.map(prune),
		files: snapshot.files ? prune(snapshot.files) : undefined,
	};
}

/** Submit only a new first-apply sidecar job; final activation still proves it. */
export function beginFirstApplyEgress(
	paths: ReturnType<typeof getRuntimePaths>,
	before: SystemdUnitSnapshot,
): (() => void) | null {
	if (
		!egressSnapshotEnabled(paths) ||
		!shouldApplySystemdRuntimeUpdate(paths) ||
		readRuntimeAppliedState(paths) ||
		before.system.has(RUNTIME_SIDECAR_SYSTEM_UNIT)
	)
		return null;
	const unit = RUNTIME_SIDECAR_SYSTEM_UNIT;
	const candidate = readSystemdUnitSnapshot(paths).system.get(unit);
	if (!candidate) return null;
	const state = requiredSystemdUnitState(
		readSystemdRuntimeUnits(paths, "system", [unit]),
		"system",
		unit,
	);
	if (state.activeState !== "inactive") return null;
	systemctl(["daemon-reload"]);
	systemctl(systemUnitFileMutationArgs(paths, "enable", [unit]));
	systemctl(["start", "--no-block", unit]);
	return () => {
		if (readSystemdUnitSnapshot(paths).system.get(unit) !== candidate)
			throw new SystemdReobservationRequiredError(
				"early egress candidate changed; fresh observation is required",
			);
		// Joining the same job preserves Type=notify readiness and command failures.
		systemctl(["start", unit]);
	};
}

export function applySystemdRuntimeUpdate(
	paths: ReturnType<typeof getRuntimePaths>,
	before: SystemdUnitSnapshot,
	after: SystemdUnitSnapshot,
	opts: {
		removeStaleFiles?: () => void;
		recoverFailedUnits?: boolean;
		/** First apply only, after anonymous egress identity and snapshot ACK. */
		earlyFreshHermes?: boolean;
		restartChangedUnits?: boolean;
		invalidatedUserUnits?: readonly string[];
		activationScope?: {
			systemUnits: readonly string[];
			userUnits: readonly string[];
		};
		skipActivatedSystemUnits?: readonly string[];
		/** Active user units whose running process already matches the candidate. */
		adoptUserUnits?: readonly string[];
		desiredIdentity?: { generation: number; sourceRevision: string | null };
	},
): {
	applied: boolean;
	activated: Record<string, string>;
	systemUnitsChanged: string[];
	userUnitsChanged: string[];
} {
	const allSystem = changedSystemdUnits(before.system, after.system);
	const allUser = changedSystemdUnits(before.user, after.user, opts.invalidatedUserUnits);
	const filterChanges = (
		changes: ReturnType<typeof changedSystemdUnits>,
		units: Iterable<string>,
	): ReturnType<typeof changedSystemdUnits> => {
		const selected = new Set(units);
		return {
			added: changes.added.filter((unit) => selected.has(unit)),
			changed: changes.changed.filter((unit) => selected.has(unit)),
			removed: changes.removed.filter((unit) => selected.has(unit)),
			present: changes.present.filter((unit) => selected.has(unit)),
		};
	};
	const systemScope = new Set(
		opts.activationScope?.systemUnits ?? [...allSystem.present, ...allSystem.removed],
	);
	const system = filterChanges(allSystem, systemScope);
	const user = opts.activationScope
		? filterChanges(allUser, opts.activationScope.userUnits)
		: allUser;
	const reloadSystem = filterChanges(
		changedSystemdUnits(
			before.reload?.system ?? before.system,
			after.reload?.system ?? after.system,
		),
		systemScope,
	);
	const reloadUser = opts.activationScope
		? filterChanges(
				changedSystemdUnits(before.reload?.user ?? before.user, after.reload?.user ?? after.user),
				opts.activationScope.userUnits,
			)
		: changedSystemdUnits(before.reload?.user ?? before.user, after.reload?.user ?? after.user);
	const systemUnitsChanged = new Set([...system.added, ...system.removed]);
	const userUnitsChanged = new Set([...user.added, ...user.removed]);
	const committedState = readRuntimeAppliedState(paths);
	const committedActivated = committedState?.activated ?? {};
	const activationJournal = readSystemdActivationJournal(paths);
	const committedFingerprint = (scope: SystemdRuntimeScope, unit: string): string | undefined => {
		const committed = committedActivated[unit];
		if (
			committed !== undefined &&
			before.legacy?.some((snapshot) => snapshot[scope].get(unit) === committed)
		) {
			// Exact proof of the pre-mutation revision permits a format migration.
			// Comparing the candidate to this revision still detects real changes,
			// including an interrupted apply. Credential/drop-in changes and
			// Clawdi-owned unit changes still activate; official base-unit refreshes
			// are represented only by the full-file reload fingerprint.
			return before[scope].get(unit);
		}
		return committed;
	};
	const restartDiagnostics = (scope: SystemdRuntimeScope, unit: string) => {
		const beforeFiles = before.files?.[scope].get(unit);
		const candidateFiles = after.files?.[scope].get(unit);
		const root = scope === "system" ? paths.systemdSystemRoot : paths.systemdUserRoot;
		return {
			beforeFingerprint: before[scope].get(unit) ?? null,
			candidateFingerprint: after[scope].get(unit) ?? null,
			committedFingerprint: committedActivated[unit] ?? null,
			committedActivationFingerprint: committedFingerprint(scope, unit) ?? null,
			committedGeneration: committedState?.generation,
			committedSourceRevision: committedState?.sourceRevision,
			committedAppliedAt: committedState?.appliedAt,
			desiredGeneration: opts.desiredIdentity?.generation,
			desiredSourceRevision: opts.desiredIdentity?.sourceRevision,
			uncommittedActivationFingerprint: scope === "user" ? (activationJournal[unit] ?? null) : null,
			changedFiles: (["unit", "dropIn", "environment"] as const)
				.filter((file) => (beforeFiles?.[file] ?? null) !== (candidateFiles?.[file] ?? null))
				.map((file) =>
					file === "unit"
						? join(root, unit)
						: file === "dropIn"
							? join(root, `${unit}.d`, RUNTIME_SYSTEMD_DROP_IN_FILE)
							: join(paths.systemdEnvRoot, `${unit}.env`),
				),
			changedEnvironmentKeys: [
				...new Set([
					...(beforeFiles?.environmentKeys.keys() ?? []),
					...(candidateFiles?.environmentKeys.keys() ?? []),
				]),
			]
				.filter(
					(key) =>
						beforeFiles?.environmentKeys.get(key) !== candidateFiles?.environmentKeys.get(key),
				)
				.sort(),
		};
	};
	const pendingSystemActivation = new Set(
		system.present.filter(
			(unit) =>
				!NON_TRANSACTIONAL_SYSTEM_UNITS.has(unit) &&
				after.system.get(unit) !== committedFingerprint("system", unit),
		),
	);
	// Matching intent avoids restarting committed content on every failed retry.
	// It records an attempt, not command completion: a crash after journaling
	// rollback A but before restarting can leave B running until a desired change
	// or explicit invalidation activates the service again.
	const pendingUserActivation = new Set(
		user.present.filter(
			(unit) =>
				(activationJournal[unit] !== undefined &&
					activationJournal[unit] !== after.user.get(unit)) ||
				after.user.get(unit) !== committedFingerprint("user", unit),
		),
	);
	const recoverFailedUnits = opts.recoverFailedUnits !== false;
	const activationChanged =
		reloadSystem.added.length > 0 ||
		reloadSystem.changed.length > 0 ||
		reloadSystem.removed.length > 0 ||
		reloadUser.added.length > 0 ||
		reloadUser.changed.length > 0 ||
		reloadUser.removed.length > 0 ||
		pendingSystemActivation.size > 0 ||
		pendingUserActivation.size > 0;
	if (!shouldApplySystemdRuntimeUpdate(paths)) {
		opts.removeStaleFiles?.();
		return {
			applied: !activationChanged,
			activated: {},
			systemUnitsChanged: [...systemUnitsChanged]
				.filter((unit) => !NON_TRANSACTIONAL_SYSTEM_UNITS.has(unit))
				.sort(),
			userUnitsChanged: [...userUnitsChanged].sort(),
		};
	}
	const systemStates = readSystemdRuntimeUnits(paths, "system", [
		...system.present,
		...system.removed,
	]);
	const userStates = readSystemdRuntimeUnits(paths, "user", [...user.present, ...user.removed]);
	const gateway = "hermes-gateway.service";
	const gatewayState = userStates.get(gateway)?.activeState;
	if (
		user.present.includes(gateway) &&
		(pendingUserActivation.has(gateway) || opts.invalidatedUserUnits?.includes(gateway)) &&
		gatewayState !== "inactive" &&
		gatewayState !== "failed"
	) {
		// Supported Hermes releases include gateways whose SIGUSR1 enters a bounded
		// shutdown. A manager state or idle snapshot cannot fence new cron work.
		// Defer before touching peer services (including the current dashboard).
		if (
			opts.invalidatedUserUnits?.includes(gateway) &&
			activationJournal[gateway] !== "awaiting-inactive"
		) {
			// Native repairs can invalidate once even when the unit fingerprint is unchanged.
			recordSystemdActivationIntent(paths, { [gateway]: "awaiting-inactive" });
		}
		throw new SystemdReobservationRequiredError(
			"Hermes gateway activation deferred until the service is inactive for maintenance",
		);
	}
	opts.removeStaleFiles?.();
	// Native updates and interrupted applies can predate the filesystem snapshot.
	if (
		reloadSystem.added.length > 0 ||
		reloadSystem.changed.length > 0 ||
		reloadSystem.removed.length > 0 ||
		[...systemStates.values()].some((state) => state.needDaemonReload)
	) {
		systemctl(["daemon-reload"]);
	}
	if (
		reloadUser.added.length > 0 ||
		reloadUser.changed.length > 0 ||
		reloadUser.removed.length > 0 ||
		[...userStates.values()].some((state) => state.needDaemonReload)
	) {
		runtimeUserSystemctl(paths, ["daemon-reload"]);
	}
	if (system.removed.length > 0) {
		systemctl(["stop", ...system.removed]);
		systemctl(systemUnitFileMutationArgs(paths, "disable", system.removed));
	}
	if (user.removed.length > 0) {
		runtimeUserSystemctl(paths, ["stop", ...user.removed]);
		runtimeUserSystemctl(paths, ["disable", ...user.removed]);
	}

	const skipActivatedSystemUnits = new Set(opts.skipActivatedSystemUnits ?? []);
	const enableSystemUnits: string[] = [];
	const resetFailedSystemUnits: string[] = [];
	const startSystemUnits: string[] = [];
	const restartSystemUnits: string[] = [];
	for (const unit of system.present) {
		const state = requiredSystemdUnitState(systemStates, "system", unit);
		if (skipActivatedSystemUnits.has(unit)) continue;
		if (!systemdUnitEnabled(state)) enableSystemUnits.push(unit);
		if (
			shouldRecoverFailedSystemdUnit({
				activeState: state.activeState,
				changed: system.added.includes(unit) || system.changed.includes(unit),
				pendingActivation: pendingSystemActivation.has(unit),
				recoverFailedUnits,
			})
		) {
			resetFailedSystemUnits.push(unit);
			startSystemUnits.push(unit);
			systemUnitsChanged.add(unit);
			continue;
		}
		if (state.activeState === "inactive") {
			startSystemUnits.push(unit);
			systemUnitsChanged.add(unit);
			continue;
		}
		if (
			state.activeState === "active" &&
			((opts.restartChangedUnits && system.changed.includes(unit)) ||
				pendingSystemActivation.has(unit))
		) {
			restartSystemUnits.push(unit);
			systemUnitsChanged.add(unit);
		}
	}
	// Each reconciliation makes at most one recovery attempt per failed unit.
	// Transitional units remain untouched and fail final proof below.
	if (enableSystemUnits.length > 0) {
		systemctl(systemUnitFileMutationArgs(paths, "enable", enableSystemUnits));
	}
	if (resetFailedSystemUnits.length > 0) {
		systemctl(["reset-failed", ...resetFailedSystemUnits]);
	}
	const activateSystemUnits = () => {
		if (startSystemUnits.length > 0) systemctl(["start", ...startSystemUnits]);
		if (restartSystemUnits.length > 0) {
			for (const unit of restartSystemUnits) {
				log.info("runtime.systemd_restart", {
					scope: "system",
					unit,
					changed: system.changed.includes(unit),
					pendingActivation: pendingSystemActivation.has(unit),
					...restartDiagnostics("system", unit),
				});
			}
			systemctl(["restart", ...restartSystemUnits]);
		}
	};
	if (!egressSnapshotEnabled(paths) && !openClawHotApplyEnabled()) activateSystemUnits();
	const enableUserUnits: string[] = [];
	const resetFailedUserUnits: string[] = [];
	const startUserUnits: string[] = [];
	const restartUserUnits: string[] = [];
	for (const unit of user.present) {
		const state = requiredSystemdUnitState(userStates, "user", unit);
		if (!systemdUnitEnabled(state)) enableUserUnits.push(unit);
		const recoverFailedUserUnit = shouldRecoverFailedSystemdUnit({
			activeState: state.activeState,
			changed: user.added.includes(unit) || user.changed.includes(unit),
			pendingActivation: pendingUserActivation.has(unit),
			recoverFailedUnits,
		});
		if (recoverFailedUserUnit) {
			resetFailedUserUnits.push(unit);
			userUnitsChanged.add(unit);
		}
		if (state.activeState === "inactive" || recoverFailedUserUnit) {
			startUserUnits.push(unit);
			userUnitsChanged.add(unit);
			continue;
		}
		if (state.activeState !== "active") continue;
		if (opts.adoptUserUnits?.includes(unit)) continue;
		// File repair is reload work. Restart only when the candidate differs
		// from the committed activation, a prior activation is uncommitted,
		// or native state explicitly invalidates it.
		if (opts.invalidatedUserUnits?.includes(unit) || pendingUserActivation.has(unit)) {
			restartUserUnits.push(unit);
			userUnitsChanged.add(unit);
		}
	}
	if (enableUserUnits.length > 0) {
		runtimeUserSystemctl(paths, ["enable", ...enableUserUnits]);
	}
	if (resetFailedUserUnits.length > 0) {
		runtimeUserSystemctl(paths, ["reset-failed", ...resetFailedUserUnits]);
	}
	const dashboard = "clawdi-hermes-dashboard.service";
	const earlyDashboard =
		opts.earlyFreshHermes &&
		hermesWasWarmed(paths) &&
		!existsSync(paths.appliedState) &&
		startUserUnits.includes(dashboard) &&
		startUserUnits.includes(gateway) &&
		requiredSystemdUnitState(userStates, "user", dashboard).activeState === "inactive" &&
		requiredSystemdUnitState(userStates, "user", gateway).activeState === "inactive";
	const activatingUserUnits = new Set([...startUserUnits, ...restartUserUnits]);
	recordSystemdActivationIntent(
		paths,
		Object.fromEntries(
			[...after.user].filter(
				([unit]) =>
					activatingUserUnits.has(unit) && activationJournal[unit] !== "awaiting-inactive",
			),
		),
	);
	if (earlyDashboard) {
		// Verified anonymous egress is already ready. Overlap the dashboard's
		// Python imports with platform activation, then start the gateway after
		// HTTP readiness to avoid competing Python startup trees on two CPUs.
		if (readSystemdComponentFingerprint(paths, "user", dashboard) !== after.user.get(dashboard))
			throw new SystemdReobservationRequiredError("early dashboard candidate changed");
		runtimeUserSystemctl(paths, ["start", dashboard]);
	}
	if (egressSnapshotEnabled(paths) || openClawHotApplyEnabled()) activateSystemUnits();

	if (startUserUnits.length > 0) {
		if (
			hermesWasWarmed(paths) &&
			!existsSync(paths.appliedState) &&
			startUserUnits.includes(dashboard) &&
			startUserUnits.includes(gateway)
		) {
			// On a small tenant shape, both Python startup trees compete for the
			// same CPUs. Establish the interactive dashboard first; gateway and
			// channel readiness still pass the normal observation proof afterward.
			if (!earlyDashboard) runtimeUserSystemctl(paths, ["start", dashboard]);
			profileRuntimeStep("systemd.hermes-dashboard-ready", waitForHermesDashboard);
			runtimeUserSystemctl(paths, [
				"start",
				...startUserUnits.filter((unit) => unit !== dashboard),
			]);
		} else {
			runtimeUserSystemctl(paths, ["start", ...startUserUnits]);
		}
	}
	if (restartUserUnits.length > 0) {
		for (const unit of restartUserUnits) {
			log.info("runtime.systemd_restart", {
				scope: "user",
				unit,
				changed: user.changed.includes(unit),
				pendingActivation: pendingUserActivation.has(unit),
				invalidated: opts.invalidatedUserUnits?.includes(unit) ?? false,
				...restartDiagnostics("user", unit),
			});
		}
		runtimeUserSystemctl(paths, ["restart", ...restartUserUnits]);
	}
	if (
		!activationChanged &&
		system.present.every((unit) => {
			const state = requiredSystemdUnitState(systemStates, "system", unit);
			return (
				state.loadState !== "not-found" &&
				state.activeState === "active" &&
				!state.needDaemonReload &&
				systemdUnitEnabled(state)
			);
		}) &&
		user.present.every((unit) => {
			const state = requiredSystemdUnitState(userStates, "user", unit);
			return (
				state.loadState !== "not-found" &&
				state.activeState === "active" &&
				!state.needDaemonReload &&
				systemdUnitEnabled(state)
			);
		})
	) {
		return {
			applied: true,
			activated: Object.fromEntries(
				[
					...system.present.filter((unit) => !NON_TRANSACTIONAL_SYSTEM_UNITS.has(unit)),
					...user.present,
				]
					.map((unit) => [unit, after.system.get(unit) ?? after.user.get(unit)])
					.filter((entry): entry is [string, string] => entry[1] !== undefined),
			),
			systemUnitsChanged: [],
			userUnitsChanged: [],
		};
	}

	const poolPath = egressSnapshotEnabled(paths) || openClawHotApplyEnabled();
	const finalSystemStates = poolPath
		? readSystemdRuntimeUnits(paths, "system", [...system.present, ...system.removed])
		: null;
	const finalUserStates = poolPath
		? readSystemdRuntimeUnits(paths, "user", [...user.present, ...user.removed])
		: null;
	const finalState = (scope: SystemdRuntimeScope, unit: string) => {
		const states = scope === "system" ? finalSystemStates : finalUserStates;
		return requiredSystemdUnitState(
			states ?? readSystemdRuntimeUnits(paths, scope, [unit]),
			scope,
			unit,
		);
	};
	const systemConverged = system.present.every((unit) => {
		const state = finalState("system", unit);
		return (
			state.loadState !== "not-found" &&
			state.activeState === "active" &&
			!state.needDaemonReload &&
			systemdUnitEnabled(state)
		);
	});
	const userConverged = user.present.every((unit) => {
		const state = finalState("user", unit);
		return !(
			state.loadState === "not-found" ||
			state.activeState !== "active" ||
			state.needDaemonReload ||
			!systemdUnitEnabled(state)
		);
	});
	const removedSystemConverged = system.removed.every((unit) => {
		const state = finalState("system", unit);
		return systemdUnitAbsentOrInactive(state) && systemdUnitAbsentOrDisabled(state);
	});
	const removedUserConverged = user.removed.every((unit) => {
		const state = finalState("user", unit);
		return systemdUnitAbsentOrInactive(state) && systemdUnitAbsentOrDisabled(state);
	});
	const applied =
		systemConverged && userConverged && removedSystemConverged && removedUserConverged;
	const activated = applied
		? Object.fromEntries(
				[
					...system.present.filter((unit) => !NON_TRANSACTIONAL_SYSTEM_UNITS.has(unit)),
					...user.present,
				]
					.map((unit) => [unit, after.system.get(unit) ?? after.user.get(unit)])
					.filter((entry): entry is [string, string] => entry[1] !== undefined),
			)
		: {};
	return {
		applied,
		activated,
		systemUnitsChanged: [...systemUnitsChanged]
			.filter((unit) => !NON_TRANSACTIONAL_SYSTEM_UNITS.has(unit))
			.sort(),
		userUnitsChanged: [...userUnitsChanged].sort(),
	};
}

function waitForHermesDashboard(): void {
	const result = spawnSync(
		"bash",
		[
			"-c",
			"for i in $(seq 1 120); do " +
				"code=$(curl --max-time 1 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9119/ || true); " +
				"case $code in 200|302|401) exit 0;; esac; sleep 0.25; done; exit 1",
		],
		{ stdio: "ignore", timeout: 45_000 },
	);
	if (result.status !== 0)
		throw new Error("Hermes dashboard did not become ready before gateway start");
}

function readSystemdRuntimeUnits(
	paths: ReturnType<typeof getRuntimePaths>,
	scope: SystemdRuntimeScope,
	units: readonly string[],
): Map<string, SystemdUnitManagerState> {
	const uniqueUnits = [...new Set(units)].sort();
	const states = new Map<string, SystemdUnitManagerState>();
	if (uniqueUnits.length === 0) return states;
	const showArgs = [
		"show",
		"--all",
		...uniqueUnits,
		"--property=LoadState",
		"--property=ActiveState",
		"--property=NeedDaemonReload",
		"--property=Job",
	];
	const show = systemdCommandResult(paths, scope, showArgs);
	assertCommandSucceeded(systemdCommandName(scope), showArgs, show);
	const blocks = show.stdout
		.trim()
		.split(/\r?\n\s*\r?\n/)
		.filter(Boolean);
	if (blocks.length !== uniqueUnits.length) {
		throw new Error(`systemd ${scope} returned incomplete batched manager state`);
	}
	const enabled = readSystemdUnitEnablement(paths, scope, uniqueUnits);
	for (const [index, unit] of uniqueUnits.entries()) {
		states.set(
			unit,
			parseSystemdUnitManagerState(scope, unit, blocks[index] ?? "", enabled.get(unit)),
		);
	}
	return states;
}
function requiredSystemdUnitState(
	states: ReadonlyMap<string, SystemdUnitManagerState>,
	scope: SystemdRuntimeScope,
	unit: string,
): SystemdUnitManagerState {
	const state = states.get(unit);
	if (!state) throw new Error(`systemd ${scope} unit ${unit} was not preflighted`);
	return state;
}

function parseSystemdUnitManagerState(
	scope: SystemdRuntimeScope,
	unit: string,
	show: string,
	enabled: boolean | undefined,
): SystemdUnitManagerState {
	const properties = parseSystemctlShow(show);
	const loadState = properties.LoadState;
	const activeState = properties.ActiveState;
	const needDaemonReload = properties.NeedDaemonReload;
	const job = properties.Job;
	if (!loadState || !activeState || !needDaemonReload || job === undefined) {
		throw new Error(`systemd ${scope} unit ${unit} returned incomplete manager state`);
	}
	if (needDaemonReload !== "yes" && needDaemonReload !== "no") {
		throw new Error(
			`systemd ${scope} unit ${unit} returned invalid NeedDaemonReload: ${needDaemonReload}`,
		);
	}
	if (job !== "" && !/^[1-9][0-9]*$/.test(job)) {
		throw new Error(`systemd ${scope} unit ${unit} returned invalid Job: ${job}`);
	}
	// Restart=always can be activating/auto-restart without a Job. Admit its
	// repair and let final readiness determine whether it recovered.
	if (job !== "") {
		throw new SystemdReobservationRequiredError(
			`systemd ${scope} unit ${unit} has unfinished work; fresh observation is required`,
		);
	}
	const managerState = {
		loadState,
		activeState,
		needDaemonReload: needDaemonReload === "yes",
	};
	return { ...managerState, enabled };
}

function readSystemdUnitEnablement(
	paths: ReturnType<typeof getRuntimePaths>,
	scope: SystemdRuntimeScope,
	units: readonly string[],
): Map<string, boolean> {
	const args = ["is-enabled", ...units];
	const result = systemdCommandResult(paths, scope, args);
	if (result.status === null || result.error) {
		assertCommandSucceeded(systemdCommandName(scope), args, result);
	}
	const output = result.stdout.trim().split(/\r?\n/);
	return new Map(
		units.map((unit, index) => {
			const state = output.length === units.length ? output[index]?.trim() : undefined;
			if (state === "enabled") return [unit, true];
			if (state === "disabled") return [unit, false];
			return [unit, probeSystemdUnitEnabled(paths, scope, unit)];
		}),
	);
}

function probeSystemdUnitEnabled(
	paths: ReturnType<typeof getRuntimePaths>,
	scope: SystemdRuntimeScope,
	unit: string,
): boolean {
	const args = ["is-enabled", "--quiet", unit];
	const result = systemdCommandResult(paths, scope, args);
	if (result.status === null || result.error) {
		assertCommandSucceeded(systemdCommandName(scope), args, result);
	}
	return result.status === 0;
}

function systemdCommandResult(
	paths: ReturnType<typeof getRuntimePaths>,
	scope: SystemdRuntimeScope,
	args: string[],
): CommandResult {
	return scope === "system" ? systemctlResult(args) : runtimeUserSystemctlResult(paths, args);
}

function systemdCommandName(scope: SystemdRuntimeScope): string {
	return scope === "system" ? systemctlPath() : "systemctl --user";
}

function systemdUnitEnabled(state: SystemdUnitManagerState): boolean {
	return state.enabled === true;
}

function systemdUnitAbsentOrInactive(state: SystemdUnitManagerState): boolean {
	return state.loadState === "not-found" || state.activeState === "inactive";
}

function systemdUnitAbsentOrDisabled(state: SystemdUnitManagerState): boolean {
	return state.loadState === "not-found" || state.enabled === false;
}

function shouldApplySystemdRuntimeUpdate(paths: ReturnType<typeof getRuntimePaths>): boolean {
	const override = process.env.CLAWDI_SYSTEMD_APPLY?.trim().toLowerCase();
	if (override === "1" || override === "true") return true;
	if (override === "0" || override === "false") return false;
	return usesRuntimeSystemUnitFiles(paths);
}

function usesRuntimeSystemUnitFiles(paths: ReturnType<typeof getRuntimePaths>): boolean {
	return paths.systemdSystemRoot === "/run/systemd/system";
}

function systemUnitFileMutationArgs(
	paths: ReturnType<typeof getRuntimePaths>,
	command: "enable" | "disable",
	units: readonly string[],
): string[] {
	return [command, ...(usesRuntimeSystemUnitFiles(paths) ? ["--runtime"] : []), ...units];
}

function systemctl(args: string[]): string {
	const result = systemctlResult(args);
	assertCommandSucceeded(systemctlPath(), args, result);
	return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

function systemctlResult(args: string[]): CommandResult {
	return profileRuntimeStep(systemdProfileLabel("system", args), () =>
		runCommandResult(systemctlPath(), args),
	);
}

function systemdProfileLabel(scope: SystemdRuntimeScope, args: string[]): string {
	const verb = args[0] ?? "";
	const actions = [
		"show",
		"is-enabled",
		"enable",
		"disable",
		"start",
		"restart",
		"stop",
		"daemon-reload",
		"reset-failed",
	];
	return `systemd.${scope}.${actions.includes(verb) ? verb : "command"}`;
}

function runtimeUserSystemctl(paths: ReturnType<typeof getRuntimePaths>, args: string[]): string {
	const result = runtimeUserSystemctlResult(paths, args);
	assertCommandSucceeded("systemctl --user", args, result);
	return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

function runtimeUserSystemctlResult(
	paths: ReturnType<typeof getRuntimePaths>,
	args: string[],
): CommandResult {
	const runtimeUser = runtimeUserName();
	if (runtimeUser !== "root") {
		const uid = String(runtimeUserUid(runtimeUser));
		const child = buildRuntimeUserCommand(
			runtimeUser,
			paths.userHome,
			systemctlPath(),
			["--user", ...args],
			{ environment: runtimeUserSystemdEnvironment(uid), preserveSession: true },
		);
		return profileRuntimeStep(systemdProfileLabel("user", args), () =>
			runCommandResult(child.command, child.args, child.env),
		);
	}
	return profileRuntimeStep(systemdProfileLabel("user", args), () =>
		runCommandResult(systemctlPath(), ["--user", ...args]),
	);
}

export function assertRuntimeUserCanRead(path: string, home: string): void {
	const runtimeUser = runtimeUserName();
	const proof = buildRuntimeUserCommand(runtimeUser, home, "test", ["-r", path], {
		preserveSession: true,
	});
	runCommand(proof.command, proof.args, proof.env);
}

function runCommand(command: string, args: string[], env?: Record<string, string>): string {
	const result = runCommandResult(command, args, env);
	assertCommandSucceeded(command, args, result);
	return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

export function runCommandResult(
	command: string,
	args: string[],
	env?: Record<string, string>,
	timeoutMs = SYSTEMD_COMMAND_TIMEOUT_MS,
): CommandResult {
	if (process.platform !== "linux") {
		throw new Error("systemd runtime commands require Linux");
	}
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
		throw new Error("systemd command timeout must be a positive integer");
	}
	// GNU timeout supervises its own process group. A spawnSync timeout kills
	// only the direct child, leaving descendants holding stdout/stderr open.
	const result = spawnSync(
		"/usr/bin/timeout",
		["--signal=KILL", `${timeoutMs / 1000}s`, command, ...args],
		{
			encoding: "utf8",
			...(env ? { env: { ...process.env, ...env } } : {}),
		},
	);
	if (result.error && "code" in result.error && result.error.code === "ENOENT") {
		throw new Error(
			"systemd runtime commands require GNU timeout at /usr/bin/timeout; install GNU coreutils",
		);
	}
	// SIGKILL also terminates timeout itself. A killed/OOM client is likewise
	// an unknown manager outcome; neither result proves that a job was cancelled.
	if (result.signal === "SIGKILL" || result.status === 124 || result.status === 137) {
		throw new SystemdReobservationRequiredError();
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		...(result.error ? { error: result.error } : {}),
	};
}

function assertCommandSucceeded(command: string, args: string[], result: CommandResult): void {
	if (result.status === 0) return;
	const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
	throw new Error(
		`${command} ${args.join(" ")} failed${result.status === null ? "" : ` (${result.status})`}${
			result.error ? `: ${result.error.message}` : ""
		}${output ? `: ${output.slice(0, 1000)}` : ""}`,
	);
}
