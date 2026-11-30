import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { sanitizeMetadata } from "../lib/sanitize";
import { spawnRuntimeUserCommand } from "../runtime/runtime-user-command";
import {
	inheritedOpenClawEnvironment,
	resolveOpenClawCommandPath,
	runOpenClawCommand,
} from "./openclaw-command";

const WORKSPACE_RESOLUTION_ERROR =
	"OpenClaw workspace resolution requires `openclaw agents list --json`";
const WORKSPACE_TIMEOUT_MS = 15_000;
const pollWorkspaces = new WeakMap<object, Map<string, Promise<string>>>();

export interface OpenClawAgentWorkspace {
	id: string;
	workspace: string;
}

export function openClawAgentId(): string {
	return process.env.OPENCLAW_AGENT_ID?.trim() || "main";
}

export function parseOpenClawAgentWorkspaces(output: string): OpenClawAgentWorkspace[] {
	const parsed = JSON.parse(output) as unknown;
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((value): OpenClawAgentWorkspace[] => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return [];
		const entry = value as Record<string, unknown>;
		return typeof entry.id === "string" &&
			typeof entry.workspace === "string" &&
			isAbsolute(entry.workspace)
			? [{ id: entry.id, workspace: entry.workspace }]
			: [];
	});
}

export function listOpenClawAgentWorkspaces(): OpenClawAgentWorkspace[] {
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim();
	const asRuntimeUser = Boolean(runtimeUser && runtimeUser !== "root");
	let result: ReturnType<typeof spawnSync>;
	try {
		const home = process.env.HOME ?? homedir();
		const args = ["agents", "list", "--json"];
		result = asRuntimeUser
			? spawnRuntimeUserCommand(resolveOpenClawCommandPath(home), args, home, home, {
					environmentOverrides: inheritedOpenClawEnvironment(),
					maxBufferBytes: 1024 * 1024,
					timeoutMs: WORKSPACE_TIMEOUT_MS,
				})
			: spawnSync("openclaw", args, {
					encoding: "utf8",
					env: process.env,
					maxBuffer: 1024 * 1024,
					timeout: WORKSPACE_TIMEOUT_MS,
					killSignal: "SIGKILL",
				});
	} catch (error) {
		throw workspaceResolutionError(asRuntimeUser, workspaceCommandFailure(error));
	}
	if (result.status !== 0) {
		throw workspaceResolutionError(
			asRuntimeUser,
			result.error
				? workspaceCommandFailure(result.error)
				: exitReason(result.status, result.stderr),
		);
	}
	return requireOpenClawAgentWorkspaces(String(result.stdout), asRuntimeUser);
}

export function resolveOpenClawAgentWorkspace(agentId = openClawAgentId()): string {
	return workspaceForAgent(listOpenClawAgentWorkspaces(), agentId);
}

export async function resolveOpenClawAgentWorkspaceAsync(
	agentId = openClawAgentId(),
	signal?: AbortSignal,
	pollCycle?: object,
	fresh = false,
): Promise<string> {
	signal?.throwIfAborted();
	if (pollCycle) {
		let workspaces = pollWorkspaces.get(pollCycle);
		if (!workspaces) {
			workspaces = new Map();
			pollWorkspaces.set(pollCycle, workspaces);
		}
		const cached = fresh ? undefined : workspaces.get(agentId);
		if (cached) {
			const workspace = await cached;
			signal?.throwIfAborted();
			try {
				// Re-resolve a disappeared or unreadable workspace before polling its Skills.
				await readdir(workspace);
				signal?.throwIfAborted();
				return workspace;
			} catch {
				signal?.throwIfAborted();
				workspaces.delete(agentId);
			}
		}
		const reading = resolveOpenClawAgentWorkspaceAsync(agentId, signal);
		workspaces.set(agentId, reading);
		try {
			return await reading;
		} catch (error) {
			if (workspaces.get(agentId) === reading) workspaces.delete(agentId);
			throw error;
		}
	}
	const runtimeUser = process.env.CLAWDI_RUNTIME_USER?.trim();
	const asRuntimeUser = Boolean(runtimeUser && runtimeUser !== "root");
	let stdout: string;
	try {
		stdout = await runOpenClawCommand(["agents", "list", "--json"], {
			signal,
			maxBuffer: 1024 * 1024,
			timeout: WORKSPACE_TIMEOUT_MS,
		});
	} catch (error) {
		signal?.throwIfAborted();
		throw workspaceResolutionError(asRuntimeUser, workspaceCommandFailure(error));
	}
	return workspaceForAgent(requireOpenClawAgentWorkspaces(stdout, asRuntimeUser), agentId);
}

function workspaceResolutionError(asRuntimeUser: boolean, reason: string): Error {
	return new Error(
		asRuntimeUser ? WORKSPACE_RESOLUTION_ERROR : `${WORKSPACE_RESOLUTION_ERROR}: ${reason}`,
	);
}

function workspaceCommandFailure(error: unknown): string {
	if (error instanceof Error && "code" in error) {
		if (error.code === "ENOENT") return "not found on daemon PATH";
		if (
			error.code === "ETIMEDOUT" ||
			(error.code === null && "killed" in error && error.killed === true)
		) {
			return `timed out after ${WORKSPACE_TIMEOUT_MS / 1000}s`;
		}
		if (typeof error.code === "number") {
			return exitReason(error.code, "stderr" in error ? error.stderr : undefined);
		}
	}
	return "could not run the command";
}

function exitReason(code: number | null, stderr: unknown): string {
	if (code === null) return "terminated before returning a workspace";
	const line =
		typeof stderr === "string" ? sanitizeMetadata(stderr.split(/\r?\n/, 1)[0] ?? "") : "";
	if (
		code === 127 &&
		/^(?:\/usr\/bin\/)?env: ['‘]?node['’]?: No such file or directory$/.test(line)
	) {
		return "exited 127: node not found on daemon PATH";
	}
	// Config and plugin errors can echo credentials. Only send OpenClaw's fixed diagnostic text.
	const diagnostic =
		/^(OpenClaw config (?:is invalid|could not be read))$/.exec(line)?.[0] ??
		/^(Invalid config|Config could not be read) at /.exec(line)?.[1];
	return `exited ${code}: ${diagnostic ?? "check the command output in a terminal"}`;
}

function requireOpenClawAgentWorkspaces(
	output: string,
	asRuntimeUser: boolean,
): OpenClawAgentWorkspace[] {
	let summaries: OpenClawAgentWorkspace[];
	try {
		summaries = parseOpenClawAgentWorkspaces(output);
	} catch {
		throw workspaceResolutionError(asRuntimeUser, "returned invalid JSON");
	}
	if (summaries.length === 0) {
		throw workspaceResolutionError(asRuntimeUser, "returned no usable workspaces");
	}
	return summaries;
}

function workspaceForAgent(workspaces: OpenClawAgentWorkspace[], agentId: string): string {
	const workspace = workspaces.find((entry) => entry.id === agentId)?.workspace;
	if (!workspace)
		throw new Error(`OpenClaw agent ${agentId} is not present in the official agent roster`);
	return workspace;
}
