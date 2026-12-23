import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingAuth } from "../lib/config";
import { AuthorizationRequiredError } from "../lib/require-auth";
import { adapterForType } from "../lib/select-adapter";
import { rejectUnsupportedOpts, runDaemonWorkers, startDaemonControlRpc } from "./serve";

/**
 * Behavior tests for daemon singleton handler behavior:
 *   - rejectUnsupportedOpts (helper used by status/uninstall/restart/logs/doctor)
 *   - singleton daemon handlers rejecting legacy target selectors
 *
 * Strategy: swap `process.exit` to throw a tagged error so we can
 * `expect(...).toThrow()` and inspect the captured `console.error`
 * output. Real listRegisteredAgentTypes / file-system calls are
 * left in place — the test environment has 0 registered agents,
 * which is enough to hit every "rejects before reaching the OS"
 * branch we care about.
 */

const captured = {
	stdout: [] as string[],
	stderr: [] as string[],
	exitCode: null as number | null,
};

class ExitCalled extends Error {
	constructor(public code: number) {
		super(`process.exit(${code})`);
	}
}

function rpcOAuthAccessToken(): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256", typ: "at+jwt" })}.${encode({
		iss: "https://clerk.example.test",
		client_id: "clawdi-cli",
		aud: "clawdi-api",
		azp: "https://accounts.clawdi.test",
		sub: "rpc-oauth-user",
		exp: Math.floor(Date.now() / 1_000) + 3_600,
	})}.signature`;
}

function rpcPendingAuth(): PendingAuth {
	return {
		authType: "clerk_oauth_device",
		state: "rpc-state",
		deviceCode: "rpc-private-device-code",
		userCode: "ABCD-EFGH",
		verificationUri: "https://accounts.example.test/device",
		verificationUriComplete: "https://accounts.example.test/device?user_code=ABCD-EFGH",
		interval: 5,
		issuer: "https://clerk.example.test",
		clientId: "clawdi-cli",
		tokenEndpoint: "https://clerk.example.test/oauth/token",
		expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		apiUrl: "https://cloud.example.test",
		endpointBinding: {
			version: 1,
			cloudApiOrigin: "https://cloud.example.test",
			hostedApiOrigin: "https://deploy.example.test",
		},
		scopes: ["openid", "profile", "email", "offline_access"],
	};
}

let restoreExit: (() => void) | null = null;

beforeEach(() => {
	captured.stdout = [];
	captured.stderr = [];
	captured.exitCode = null;
	const origExit = process.exit;
	const origLog = console.log;
	const origErr = console.error;
	process.exit = ((code?: number) => {
		captured.exitCode = code ?? 0;
		throw new ExitCalled(code ?? 0);
	}) as typeof process.exit;
	console.log = (...args: unknown[]) => {
		captured.stdout.push(args.map(String).join(" "));
	};
	console.error = (...args: unknown[]) => {
		captured.stderr.push(args.map(String).join(" "));
	};
	restoreExit = () => {
		process.exit = origExit;
		console.log = origLog;
		console.error = origErr;
	};
});

afterEach(() => {
	restoreExit?.();
	restoreExit = null;
});

describe("rejectUnsupportedOpts", () => {
	const ALLOWED = new Set(["agent", "json"]);

	it("returns silently when opts only contain allowed keys", () => {
		expect(() => rejectUnsupportedOpts("foo", { agent: "x", json: true }, ALLOWED)).not.toThrow();
		expect(captured.exitCode).toBeNull();
	});

	it("returns silently on empty opts", () => {
		expect(() => rejectUnsupportedOpts("foo", {}, ALLOWED)).not.toThrow();
		expect(captured.exitCode).toBeNull();
	});

	it("exits 1 when an unsupported key is present", () => {
		expect(() =>
			rejectUnsupportedOpts("doctor", { agent: "codex", environmentId: "x" }, new Set(["json"])),
		).toThrow(ExitCalled);
		expect(captured.exitCode).toBe(1);
		// Both offenders surfaced, kebab-cased, in the error.
		const msg = captured.stderr.join("\n");
		expect(msg).toMatch(/daemon doctor/);
		expect(msg).toMatch(/--agent/);
		expect(msg).toMatch(/--environment-id/);
	});

	it("kebab-cases camelCase option names in the error", () => {
		expect(() =>
			rejectUnsupportedOpts("status", { environmentId: "x" }, new Set(["agent"])),
		).toThrow(ExitCalled);
		expect(captured.stderr.join("\n")).toMatch(/--environment-id/);
		expect(captured.stderr.join("\n")).not.toMatch(/--environmentId/);
	});
});

describe("daemon worker ownership", () => {
	it("starts one runtime observation producer for multiple live-sync targets", async () => {
		const adapter = adapterForType("codex");
		if (!adapter) throw new Error("expected codex adapter");
		let producerStarts = 0;
		let engineStarts = 0;
		await runDaemonWorkers({
			targets: [
				{ agentType: "codex", adapter, environmentId: "env-one" },
				{ agentType: "codex", adapter, environmentId: "env-two" },
			],
			abortController: new AbortController(),
			forcePollWatcher: true,
			runObservationProducer: async () => {
				producerStarts += 1;
			},
			runEngine: async () => {
				engineStarts += 1;
			},
		});

		expect(producerStarts).toBe(1);
		expect(engineStarts).toBe(2);
	});

	it("starts the runtime observation producer with liveSync agents=[]", async () => {
		let producerStarts = 0;
		let engineStarts = 0;
		await runDaemonWorkers({
			targets: [],
			abortController: new AbortController(),
			forcePollWatcher: true,
			runObservationProducer: async () => {
				producerStarts += 1;
			},
			runEngine: async () => {
				engineStarts += 1;
			},
		});

		expect(producerStarts).toBe(1);
		expect(engineStarts).toBe(0);
	});

	describe("engine isolation", () => {
		type RunEngine = NonNullable<Parameters<typeof runDaemonWorkers>[0]["runEngine"]>;
		const untilAborted = (signal: AbortSignal) =>
			new Promise<void>((resolve) => {
				if (signal.aborted) return resolve();
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		const rejectAuth: RunEngine = async (opts) => {
			opts.onUserActionRequired?.();
			opts.abortController.abort();
			throw new Error("API error 0: aborted");
		};
		let originalExitCode: typeof process.exitCode;
		beforeEach(() => {
			originalExitCode = process.exitCode;
			process.exitCode = 0;
		});
		afterEach(() => {
			process.exitCode = originalExitCode ?? 0;
		});
		const start = (runEngine: RunEngine) => {
			const codex = adapterForType("codex");
			const openclaw = adapterForType("openclaw");
			if (!codex || !openclaw) throw new Error("expected adapters");
			const shutdown = new AbortController();
			const running = runDaemonWorkers({
				targets: [
					{ agentType: "codex", adapter: codex, environmentId: "env-codex" },
					{ agentType: "openclaw", adapter: openclaw, environmentId: "env-openclaw" },
				],
				abortController: shutdown,
				forcePollWatcher: true,
				runObservationProducer: ({ abort }) => untilAborted(abort),
				runEngine,
			});
			return { running, shutdown };
		};

		it("keeps healthy engines running after another engine's auth failure", async () => {
			let healthy: AbortSignal | undefined;
			const { running, shutdown } = start(async (opts) => {
				if (opts.environmentId === "env-codex") return rejectAuth(opts);
				healthy = opts.abort;
				await untilAborted(opts.abort);
			});
			await Bun.sleep(10);

			expect(healthy?.aborted).toBe(false);
			expect(shutdown.signal.aborted).toBe(false);
			expect(process.exitCode).toBe(0);

			shutdown.abort();
			await running;
			expect(healthy?.aborted).toBe(true);
			// A later shutdown or update restart must not look like a no-restart stop.
			expect(process.exitCode).toBe(0);
		});

		it("ends the daemon without a respawn once every engine needs the user", async () => {
			// Never reach the real launchctl: it would stop the developer's own daemon.
			const root = mkdtempSync(join(tmpdir(), "clawdi-engine-isolation-"));
			const calls = join(root, "calls");
			writeFileSync(join(root, "launchctl"), `#!/bin/sh\necho "$*" >> '${calls}'\n`, {
				mode: 0o755,
			});
			const originalPath = process.env.PATH;
			const originalPlatform = process.platform;
			process.env.PATH = `${root}:${originalPath ?? ""}`;
			Object.defineProperty(process, "platform", { value: "darwin" });
			const removals = () =>
				existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").sort() : [];
			try {
				const { running, shutdown } = start(rejectAuth);
				await running;
				expect(shutdown.signal.aborted).toBe(true);
				expect(process.exitCode).toBe(2);
				for (let i = 0; i < 200 && removals().length < 2; i++) await Bun.sleep(10);
				expect(removals()).toEqual(["remove ai.clawdi.serve", "remove ai.clawdi.serve.openclaw"]);
			} finally {
				Object.defineProperty(process, "platform", { value: originalPlatform });
				process.env.PATH = originalPath;
				rmSync(root, { recursive: true, force: true });
			}
		});

		it("still fails the daemon when an engine crashes", async () => {
			const { running, shutdown } = start(async (opts) => {
				if (opts.environmentId === "env-codex") throw new Error("boom");
				await untilAborted(opts.abort);
			});
			try {
				await expect(running).rejects.toThrow("boom");
			} finally {
				shutdown.abort();
			}
		});
	});
});

describe("subcommand handler rejects parent-leaked options", () => {
	it("install rejects legacy selectors", async () => {
		const { serveInstall } = await import("./serve");
		await expect(serveInstall({ agent: "codex" } as Record<string, unknown>)).rejects.toThrow(
			ExitCalled,
		);
		expect(captured.stderr.join("\n")).toMatch(/daemon install.*--agent/);
	});

	it("uninstall rejects legacy selectors", async () => {
		const { serveUninstall } = await import("./serve");
		await expect(serveUninstall({ agent: "codex" } as Record<string, unknown>)).rejects.toThrow(
			ExitCalled,
		);
		expect(captured.stderr.join("\n")).toMatch(/daemon uninstall.*--agent/);
	});

	it("restart rejects legacy selectors", async () => {
		const { serveRestart } = await import("./serve");
		await expect(serveRestart({ agent: "codex" } as Record<string, unknown>)).rejects.toThrow(
			ExitCalled,
		);
		expect(captured.stderr.join("\n")).toMatch(/daemon restart.*--agent/);
	});

	it("uninstall rejects --environment-id", async () => {
		const { serveUninstall } = await import("./serve");
		await expect(
			serveUninstall({
				environmentId: "00000000-0000-0000-0000-000000000001",
			} as Record<string, unknown>),
		).rejects.toThrow(ExitCalled);
		expect(captured.stderr.join("\n")).toMatch(/daemon uninstall.*--environment-id/);
	});

	it("status rejects --environment-id", async () => {
		const { serveStatus } = await import("./serve");
		await expect(
			serveStatus({
				environmentId: "00000000-0000-0000-0000-000000000001",
			} as Record<string, unknown>),
		).rejects.toThrow(ExitCalled);
		expect(captured.stderr.join("\n")).toMatch(/daemon status.*--environment-id/);
	});

	it("doctor rejects --agent", async () => {
		const { serveDoctor } = await import("./serve");
		await expect(serveDoctor({ agent: "codex" } as Record<string, unknown>)).rejects.toThrow(
			ExitCalled,
		);
		expect(captured.stderr.join("\n")).toMatch(/daemon doctor.*--agent/);
	});
});

describe("daemon install activation failure", () => {
	it("preserves the unit, prints no success, and exits non-zero", async () => {
		if (process.platform !== "linux") return;
		const originalHome = process.env.HOME;
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalPath = process.env.PATH;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const originalArgv1 = process.argv[1];
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-daemon-install-failure-"));
		const stubBin = join(tmpHome, "bin");
		const fakeEntry = join(tmpHome, "clawdi-bin");
		const unit = join(tmpHome, ".config", "systemd", "user", "clawdi-serve.service");
		try {
			process.env.HOME = tmpHome;
			delete process.env.CLAWDI_HOME;
			process.env.CLAWDI_AUTH_TOKEN = "clawdi_test_token";
			mkdirSync(join(tmpHome, ".clawdi", "environments"), { recursive: true });
			writeFileSync(
				join(tmpHome, ".clawdi", "environments", "codex.json"),
				`${JSON.stringify({ id: "env-codex", agentType: "codex" })}\n`,
			);
			mkdirSync(stubBin, { recursive: true });
			writeExecutable(
				join(stubBin, "systemctl"),
				'#!/bin/sh\n[ "$*" = "--user show-environment" ] && exit 0\nexit 1\n',
			);
			process.env.PATH = `${stubBin}:${originalPath ?? ""}`;
			writeExecutable(fakeEntry, "#!/bin/sh\nexit 0\n");
			process.argv[1] = fakeEntry;

			const { serveInstall } = await import("./serve");
			await expect(serveInstall({})).rejects.toThrow(ExitCalled);

			expect(captured.exitCode).toBe(1);
			expect(existsSync(unit)).toBe(true);
			expect(captured.stderr.join("\n")).toContain("systemctl activation failed");
			expect(captured.stderr.join("\n")).toContain("systemctl --user daemon-reload");
			expect(captured.stdout.join("\n")).not.toContain("singleton daemon unit");
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			process.argv[1] = originalArgv1 ?? "";
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});

describe("full control RPC handler surface", () => {
	it("advertises sync, auth, update, and operation RPC methods", async () => {
		const { createControlRpcHandlers } = await import("./serve");
		const handlers = createControlRpcHandlers();
		const methodsResult = (await handlers.methods?.({})) as { methods?: string[] } | undefined;

		expect(methodsResult?.methods).toContain("ping");
		expect(methodsResult?.methods).toContain("status");
		expect(methodsResult?.methods?.some((method) => method.startsWith("daemon."))).toBe(false);
		expect(methodsResult?.methods).toContain("sync.push");
		expect(methodsResult?.methods).toContain("sync.pull");
		expect(methodsResult?.methods?.some((method) => method.startsWith("vault."))).toBe(false);
		expect(methodsResult?.methods).toContain("auth.login");
		expect(methodsResult?.methods).toContain("update.check");
		expect(methodsResult?.methods).toContain("update.install");
		expect(methodsResult?.methods).toContain("operation.status");
	});

	it("removes local CLI update RPCs when hosted policy owns updates", async () => {
		const previousRuntimeMode = process.env.CLAWDI_RUNTIME_MODE;
		process.env.CLAWDI_RUNTIME_MODE = "hosted";
		try {
			const { createControlRpcHandlers } = await import("./serve");
			const handlers = createControlRpcHandlers();
			const methodsResult = (await handlers.methods?.({})) as { methods?: string[] } | undefined;

			expect(methodsResult?.methods).not.toContain("update.check");
			expect(methodsResult?.methods).not.toContain("update.install");
			expect(handlers["update.check"]).toBeUndefined();
			expect(handlers["update.install"]).toBeUndefined();
		} finally {
			if (previousRuntimeMode === undefined) delete process.env.CLAWDI_RUNTIME_MODE;
			else process.env.CLAWDI_RUNTIME_MODE = previousRuntimeMode;
		}
	});

	it("requires an explicit cwd, project, or all=true for sync.push", async () => {
		const { createControlRpcHandlers } = await import("./serve");
		const handler = createControlRpcHandlers()["sync.push"];
		if (!handler) throw new Error("missing sync.push handler");

		await expect((async () => handler({}))()).rejects.toThrow(
			"sync.push RPC requires cwd or project unless all=true",
		);
	});

	it("rejects push-only sync params on pull", async () => {
		const { createControlRpcHandlers } = await import("./serve");
		const handler = createControlRpcHandlers()["sync.pull"];
		if (!handler) throw new Error("missing sync.pull handler");

		await expect(
			(async () => handler({ exclude_project: "/tmp/private", wait: true }))(),
		).rejects.toThrow("Unsupported RPC params: exclude_project");
	});

	it("does not overwrite existing auth with an unverified imported API key", async () => {
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const originalFetch = globalThis.fetch;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-auth-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		globalThis.fetch = Object.assign(async () => new Response("", { status: 401 }), {
			preconnect: originalFetch.preconnect,
		});
		try {
			const [{ createControlRpcHandlers }, { getAuth, setAuth }] = await Promise.all([
				import("./serve"),
				import("../lib/config"),
			]);
			setAuth({ apiKey: "old-key", userId: "old-user", email: "old@example.com" });
			const handler = createControlRpcHandlers()["auth.login"];
			if (!handler) throw new Error("missing auth.login handler");

			await expect(
				(async () =>
					handler({
						api_key: "bad-key",
						replace: true,
						confirm_secret_access: true,
					}))(),
			).rejects.toThrow("API key verification failed with HTTP 401");
			expect(getAuth()?.apiKey).toBe("old-key");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("binds a verified imported API key to its canonical custom Cloud origin", async () => {
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const originalFetch = globalThis.fetch;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-auth-binding-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		const requests: Request[] = [];
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL) => {
				const request = input instanceof Request ? input : new Request(input);
				requests.push(request.clone());
				return Response.json({ id: "custom-user", email: "custom@example.test" });
			},
			{ preconnect: originalFetch.preconnect },
		);
		try {
			const [{ createControlRpcHandlers }, { getStoredAuth }] = await Promise.all([
				import("./serve"),
				import("../lib/config"),
			]);
			const handler = createControlRpcHandlers()["auth.login"];
			if (!handler) throw new Error("missing auth.login handler");

			await handler({
				api_key: "custom-api-key-secret",
				api_url: "https://CUSTOM.example.test:443/",
				confirm_secret_access: true,
			});
			expect(requests.map((request) => request.url)).toEqual([
				"https://custom.example.test/v1/auth/me",
			]);
			expect(getStoredAuth()).toMatchObject({
				apiKey: "custom-api-key-secret",
				endpointBinding: {
					version: 1,
					cloudApiOrigin: "https://custom.example.test",
				},
			});
		} finally {
			globalThis.fetch = originalFetch;
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("rejects OAuth auth replacement while existing auth is present", async () => {
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-auth-replace-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		try {
			const [{ createControlRpcHandlers }, { setAuth }] = await Promise.all([
				import("./serve"),
				import("../lib/config"),
			]);
			setAuth({ apiKey: "old-key", userId: "old-user", email: "old@example.com" });
			const handler = createControlRpcHandlers()["auth.login"];
			if (!handler) throw new Error("missing auth.login handler");

			await expect(
				(async () =>
					handler({
						replace: true,
						confirm_secret_access: true,
					}))(),
			).rejects.toThrow("auth.login replace requires api_key");
		} finally {
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("starts device auth and exposes only public fields; complete polls once without callback import", async () => {
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const originalFetch = globalThis.fetch;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-device-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		let tokenCalls = 0;
		let tokenError = "authorization_pending";
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL) => {
				const request = input instanceof Request ? input : new Request(input);
				const path = new URL(request.url).pathname;
				if (path === "/v1/cli/auth/oauth/config")
					return Response.json({
						issuer: "https://clerk.example.test",
						client_id: "clawdi-cli",
					});
				if (path === "/.well-known/oauth-authorization-server")
					return Response.json({
						issuer: "https://clerk.example.test",
						device_authorization_endpoint: "https://clerk.example.test/oauth/device_authorization",
						token_endpoint: "https://clerk.example.test/oauth/token",
						grant_types_supported: [
							"urn:ietf:params:oauth:grant-type:device_code",
							"refresh_token",
						],
						token_endpoint_auth_methods_supported: ["none"],
					});
				if (path === "/oauth/device_authorization")
					return Response.json({
						device_code: "rpc-private-device-code",
						user_code: "ABCD-EFGH",
						verification_uri: "https://accounts.example.test/device",
						verification_uri_complete: "https://accounts.example.test/device?user_code=ABCD-EFGH",
						expires_in: 120,
						interval: 7,
					});
				if (path === "/oauth/token") {
					tokenCalls++;
					return Response.json({ error: tokenError }, { status: 400 });
				}
				throw new Error("Unexpected fake request");
			},
			{ preconnect: originalFetch.preconnect },
		);
		try {
			const [{ createControlRpcHandlers }, config] = await Promise.all([
				import("./serve"),
				import("../lib/config"),
			]);
			const handlers = createControlRpcHandlers();
			const login = handlers["auth.login"],
				status = handlers["auth.status"],
				complete = handlers["auth.complete"];
			if (!login || !status || !complete) throw new Error("Missing auth handlers");
			expect(await complete({})).toEqual({ status: "no_pending_auth" });
			const pending = await login({ api_url: "https://cloud.example.test" });
			expect(pending).toMatchObject({
				status: "pending",
				verification_uri: "https://accounts.example.test/device",
				verification_uri_complete: "https://accounts.example.test/device?user_code=ABCD-EFGH",
				user_code: "ABCD-EFGH",
				interval: 7,
				api_url: "https://cloud.example.test",
			});
			expect(JSON.stringify(pending)).not.toContain("rpc-private-device-code");
			const pendingStatus = await status({});
			expect(pendingStatus).toMatchObject({
				pending_auth: {
					verification_uri: "https://accounts.example.test/device",
					user_code: "ABCD-EFGH",
					api_url: "https://cloud.example.test",
				},
			});
			expect(JSON.stringify(pendingStatus)).not.toContain("rpc-private-device-code");
			await expect((async () => complete({ callback_url: "old-callback" }))()).rejects.toThrow(
				"callback_url",
			);
			await expect((async () => complete({ confirm_secret_access: true }))()).rejects.toThrow(
				"confirm_secret_access",
			);
			expect(await complete({})).toEqual({ status: "pending", interval: 7 });
			expect(await complete({})).toEqual({ status: "pending", interval: 7 });
			expect(tokenCalls).toBe(1);
			const slowHandler = createControlRpcHandlers()["auth.complete"];
			if (!slowHandler) throw new Error("Missing complete handler");
			tokenError = "slow_down";
			expect(await slowHandler({})).toEqual({ status: "pending", interval: 12 });
			expect(config.getPendingAuth()).toMatchObject({ interval: 12 });
			for (const [error, outcome] of [
				["access_denied", "denied"],
				["expired_token", "expired"],
			]) {
				config.setPendingAuth(rpcPendingAuth());
				tokenError = error ?? "";
				const once = createControlRpcHandlers()["auth.complete"];
				if (!once) throw new Error("Missing complete handler");
				expect(await once({})).toEqual({ status: outcome });
				expect(config.getPendingAuth()).toBeNull();
			}
		} finally {
			globalThis.fetch = originalFetch;
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("keeps auth.complete Cloud verification outcomes explicit and secret-free", async () => {
		const originalClawdiHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const originalFetch = globalThis.fetch;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-oauth-complete-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		try {
			const [{ createControlRpcHandlers }, config] = await Promise.all([
				import("./serve"),
				import("../lib/config"),
			]);

			for (const cloudCase of [
				"verified",
				"server_error",
				"network",
				"rejected",
				"forbidden",
				"malformed",
			] as const) {
				config.clearAuth();
				config.setPendingAuth(rpcPendingAuth());
				const handler = createControlRpcHandlers()["auth.complete"];
				if (!handler) throw new Error("missing auth.complete handler");
				const paths: string[] = [];
				globalThis.fetch = Object.assign(
					async (input: RequestInfo | URL) => {
						const request = input instanceof Request ? input : new Request(input);
						const path = new URL(request.url).pathname;
						paths.push(path);
						if (path === "/oauth/token") {
							return Response.json({
								access_token: rpcOAuthAccessToken(),
								refresh_token: `refresh-${cloudCase}-secret`,
								token_type: "Bearer",
								expires_in: 3600,
								scope: "openid profile email offline_access",
							});
						}
						if (path === "/v1/auth/me") {
							if (cloudCase === "network") {
								throw new TypeError("private network detail");
							}
							if (cloudCase === "server_error") {
								return new Response("private server detail", { status: 503 });
							}
							if (cloudCase === "rejected") {
								return new Response("private rejection detail", { status: 401 });
							}
							if (cloudCase === "forbidden") {
								return new Response("private forbidden detail", { status: 403 });
							}
							return cloudCase === "malformed"
								? Response.json({ email: "missing-id@example.test" })
								: Response.json({
										id: "rpc-cloud-user",
										email: "rpc@example.test",
										name: "RPC User",
									});
						}
						if (path === "/v1/cli/auth/oauth/revoke") {
							return Response.json({ status: "revoked" });
						}
						return new Response("unexpected", { status: 404 });
					},
					{ preconnect: originalFetch.preconnect },
				);

				let result: unknown;
				let caught: unknown;
				try {
					result = await handler({});
				} catch (error) {
					caught = error;
				}

				if (cloudCase === "verified") {
					expect(result).toMatchObject({
						status: "logged_in",
						cloud_verified: true,
						user: { id: "rpc-cloud-user" },
					});
					expect(config.getStoredAuth()).toMatchObject({ userId: "rpc-cloud-user" });
				} else if (cloudCase === "server_error" || cloudCase === "network") {
					expect(result).toEqual({
						status: "logged_in",
						cloud_verified: false,
						reason: cloudCase === "network" ? "network" : "server_error",
						...(cloudCase === "server_error" ? { http_status: 503 } : {}),
					});
					expect(config.getStoredAuth()).toMatchObject({
						refreshToken: `refresh-${cloudCase}-secret`,
					});
				} else {
					expect(caught).toBeInstanceOf(Error);
					expect(config.getStoredAuth()).toBeNull();
					expect(paths).toContain("/v1/cli/auth/oauth/revoke");
				}
				expect(config.getPendingAuth()).toBeNull();
				expect(JSON.stringify(result ?? caught)).not.toContain(`refresh-${cloudCase}-secret`);
			}
		} finally {
			globalThis.fetch = originalFetch;
			if (originalClawdiHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalClawdiHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});

describe("daemon HTTP RPC listener safety", () => {
	it("does not create or open the control RPC listener in hosted mode", async () => {
		const originalRuntimeMode = process.env.CLAWDI_RUNTIME_MODE;
		const root = mkdtempSync(join(tmpdir(), "clawdi-hosted-rpc-disabled-"));
		const controlDir = join(root, "control");
		const abort = new AbortController();
		process.env.CLAWDI_RUNTIME_MODE = "hosted";
		try {
			const rpc = await startDaemonControlRpc({}, abort.signal, { controlDir, port: 0 });
			expect(rpc).toBeNull();
			expect(existsSync(join(controlDir, "control-token"))).toBe(false);
		} finally {
			abort.abort();
			if (originalRuntimeMode === undefined) delete process.env.CLAWDI_RUNTIME_MODE;
			else process.env.CLAWDI_RUNTIME_MODE = originalRuntimeMode;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("still opens the control RPC listener outside hosted mode", async () => {
		const originalRuntimeMode = process.env.CLAWDI_RUNTIME_MODE;
		const root = mkdtempSync(join(tmpdir(), "clawdi-local-rpc-enabled-"));
		const controlDir = join(root, "control");
		const abort = new AbortController();
		process.env.CLAWDI_RUNTIME_MODE = "local";
		try {
			const rpc = await startDaemonControlRpc({}, abort.signal, { controlDir, port: 0 });
			if (!rpc) throw new Error("expected local control RPC listener");
			expect(rpc.http.port).toBeGreaterThan(0);
			expect(existsSync(rpc.tokenPath)).toBe(true);
			await rpc.close();
		} finally {
			abort.abort();
			if (originalRuntimeMode === undefined) delete process.env.CLAWDI_RUNTIME_MODE;
			else process.env.CLAWDI_RUNTIME_MODE = originalRuntimeMode;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects non-loopback listen hosts unless explicitly allowed", async () => {
		const { serve } = await import("./serve");

		await expect(
			serve({ host: "0.0.0.0", port: "17654" } as Record<string, unknown>),
		).rejects.toThrow("Refusing to listen on non-loopback HTTP RPC host 0.0.0.0");
	});

	it("allows a loopback listen host without an explicit port before continuing to the auth gate", async () => {
		const { serve } = await import("./serve");

		await expect(serve({ host: "127.0.0.1" } as Record<string, unknown>)).rejects.toThrow(
			AuthorizationRequiredError,
		);
	});

	it("allows explicit non-loopback opt-in before continuing to the auth gate", async () => {
		const originalHome = process.env.CLAWDI_HOME;
		const originalToken = process.env.CLAWDI_AUTH_TOKEN;
		const tmpHome = mkdtempSync(join(tmpdir(), "clawdi-rpc-listen-"));
		process.env.CLAWDI_HOME = join(tmpHome, ".clawdi");
		delete process.env.CLAWDI_AUTH_TOKEN;
		try {
			const { serve } = await import("./serve");
			await expect(
				serve({
					host: "0.0.0.0",
					port: "17654",
					allowRemote: true,
				} as Record<string, unknown>),
			).rejects.toThrow(AuthorizationRequiredError);
		} finally {
			if (originalHome === undefined) delete process.env.CLAWDI_HOME;
			else process.env.CLAWDI_HOME = originalHome;
			if (originalToken === undefined) delete process.env.CLAWDI_AUTH_TOKEN;
			else process.env.CLAWDI_AUTH_TOKEN = originalToken;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});

function writeExecutable(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o755 });
	chmodSync(path, 0o755);
}
