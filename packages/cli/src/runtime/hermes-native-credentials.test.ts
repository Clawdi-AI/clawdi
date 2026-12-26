import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NATIVE_AI_PROVIDERS, nativeAiProviderRuntime } from "@clawdi/shared";
import {
	HERMES_NATIVE_CREDENTIALS_HELPER,
	reconcileHermesNativeCredentials,
} from "./hermes-native-credentials";
import { nativeProviderConnections } from "./hosted-provider-resolution";
import type { RuntimeManifest } from "./manifest-contract";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(legacyWriter = false) {
	const home = mkdtempSync(join(tmpdir(), "clawdi-native-auth-"));
	roots.push(home);
	const app = join(home, ".hermes", "hermes-agent");
	mkdirSync(join(app, "hermes_cli"), { recursive: true });
	mkdirSync(join(app, "agent"), { recursive: true });
	// Test double for the audited native disk API. Only the owned row may be
	// supplied; omitted siblings must be preserved by the native writer.
	writeFileSync(
		join(app, "hermes_cli", "auth.py"),
		`
import json, os, sys
from pathlib import Path
path = Path(os.environ["HERMES_HOME"]) / "auth.json"
class AuthError(Exception):
    pass
def resolve_provider(provider):
    return {"opencode": "opencode-zen", "zen": "opencode-zen", "claude": "anthropic"}.get(provider, provider)
def read_credential_pool(provider_id=None):
    pool = json.loads(path.read_text()) if path.exists() else {}
    return pool if provider_id is None else pool.get(provider_id, [])
def write_credential_pool(provider_id, entries, *, removed_ids=()${legacyWriter ? "" : ", status_cleared_ids=()"}):
    assert all(e["id"] == "clawdi-native-api-key" for e in entries)
    pool = read_credential_pool()
    prior = {e["id"]: e for e in pool.get(provider_id, []) if e["id"] not in removed_ids}
    for entry in entries:
        old = prior.get(entry["id"], {})
        if old.get("last_status") == "exhausted" and ${legacyWriter ? 'old.get("access_token") == entry.get("access_token")' : 'entry["id"] not in status_cleared_ids'}:
            entry = {**entry, "last_status": old["last_status"], "last_error_code": old.get("last_error_code")}
        prior[entry["id"]] = entry
    pool[provider_id] = list(prior.values())
    path.write_text(json.dumps(pool))
    if (path.parent / "fail-after-write").exists():
        print("private upstream diagnostic " + str(entries), file=sys.stderr)
        raise RuntimeError("private upstream diagnostic " + str(entries))
`,
	);
	writeFileSync(
		join(app, "hermes_cli", "runtime_provider.py"),
		`
import os
from pathlib import Path
def has_named_custom_provider(provider):
    return (Path(os.environ["HERMES_HOME"]) / "custom-alias").exists()
`,
	);
	writeFileSync(
		join(app, "agent", "credential_pool.py"),
		`
class PooledCredential:
    def __init__(self, **values):
        self.values = values
    def to_dict(self):
        return {key: value for key, value in self.values.items() if key != "provider"}
`,
	);
	const auth = join(home, ".hermes", "auth.json");
	const journal = join(home, ".clawdi", "runtime", "hermes-native-credentials.json");
	const userEntry = {
		id: "personal",
		source: "manual",
		priority: 0,
		access_token: "personal-key",
		last_status: "exhausted",
	};
	writeFileSync(
		auth,
		JSON.stringify({
			anthropic: [userEntry],
			openai: [{ id: "unrelated", access_token: "other-key" }],
		}),
	);
	function run(
		providers: Array<{ providerId: string; apiKey: string; baseUrl: string }>,
		strategies: Record<string, unknown>,
		selectedProvider?: string,
	) {
		return spawnSync("python3", ["-c", HERMES_NATIVE_CREDENTIALS_HELPER, app], {
			encoding: "utf8",
			timeout: 10_000,
			env: { ...process.env, HOME: home, HERMES_HOME: join(home, ".hermes") },
			input: JSON.stringify({ providers, strategies, previousProviderIds: [], selectedProvider }),
		});
	}
	return {
		home,
		auth,
		journal,
		userEntry,
		run,
		pool: () => JSON.parse(readFileSync(auth, "utf8")),
	};
}
const credential = {
	providerId: "anthropic",
	apiKey: "connected-key",
	baseUrl: "https://api.anthropic.com",
};

test("native credentials use the official managed Hermes interpreter", () => {
	const f = fixture();
	const bin = join(f.home, ".hermes", "hermes-agent", "venv", "bin");
	mkdirSync(bin, { recursive: true });
	symlinkSync("/usr/bin/python3", join(bin, "python"));
	const result = reconcileHermesNativeCredentials({
		home: f.home,
		workspaceRoot: f.home,
		providers: [credential],
		previousProviderIds: [],
		strategies: {},
	});
	expect(result.changed).toBe(true);
	expect(
		f
			.pool()
			.anthropic.some(
				(row: { id: string; access_token: string }) =>
					row.id === "clawdi-native-api-key" && row.access_token === credential.apiKey,
			),
	).toBe(true);
});

test.each([false, true])(
	"native credentials rotate only their row and preserve other cooldowns (legacy writer: %s)",
	(legacyWriter) => {
		const f = fixture(legacyWriter);
		const initial = f.run([credential], { anthropic: "random" });
		expect(initial.status).toBe(0);
		// A never-used key has no status and is not reported; the user's exhausted row is not ours.
		expect(JSON.parse(initial.stdout)).toEqual({
			changed: true,
			selectedProvider: null,
			strategyUpdates: { anthropic: { exists: true, value: "fill_first" } },
			rejectedProviderIds: [],
		});
		const connected = f.pool();
		expect(connected.anthropic.find((row: { id: string }) => row.id === "personal")).toEqual(
			f.userEntry,
		);
		const own = connected.anthropic.find(
			(row: { id: string }) => row.id === "clawdi-native-api-key",
		);
		expect(own.priority).toBeLessThan(f.userEntry.priority);
		own.last_status = "exhausted";
		own.last_error_code = 429;
		writeFileSync(f.auth, JSON.stringify(connected));
		const throttled = f.run([credential], { anthropic: "fill_first" });
		expect(JSON.parse(throttled.stdout).rejectedProviderIds).toEqual([]);
		// Installed Hermes shape after a provider 401 on the owned row.
		own.last_error_code = 401;
		writeFileSync(f.auth, JSON.stringify(connected));
		const repeat = f.run([credential], { anthropic: "fill_first" });
		expect(repeat.status).toBe(0);
		expect(JSON.parse(repeat.stdout)).toMatchObject({
			changed: false,
			rejectedProviderIds: ["anthropic"],
		});
		expect(repeat.stdout).not.toContain(credential.apiKey);
		expect(
			f.pool().anthropic.find((row: { id: string }) => row.id === "clawdi-native-api-key")
				.last_status,
		).toBe("exhausted");
		const rotated = f.run([{ ...credential, apiKey: "rotated-key" }], { anthropic: "fill_first" });
		expect(rotated.status).toBe(0);
		expect(JSON.parse(rotated.stdout).rejectedProviderIds).toEqual([]);
		const pool = f.pool();
		expect(
			pool.anthropic.find((row: { id: string }) => row.id === "clawdi-native-api-key"),
		).toMatchObject({ access_token: "rotated-key", base_url: credential.baseUrl });
		expect(
			pool.anthropic.find((row: { id: string }) => row.id === "clawdi-native-api-key").last_status,
		).toBeUndefined();
		expect(pool.anthropic.find((row: { id: string }) => row.id === "personal")).toEqual(
			f.userEntry,
		);
		expect(pool.openai).toEqual(connected.openai);
		expect(readFileSync(f.journal, "utf8")).not.toContain("key");
	},
);

test("uses the native auth identity for selected aliases and rejects alias pool keys", () => {
	const f = fixture();
	const zen = {
		providerId: "opencode-zen",
		apiKey: "zen-key",
		baseUrl: "https://opencode.ai/zen/v1",
	};
	const result = f.run([zen], { "opencode-zen": "random" }, "opencode");
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		selectedProvider: "opencode-zen",
		strategyUpdates: { "opencode-zen": { exists: true, value: "fill_first" } },
	});
	expect(f.pool()["opencode-zen"]).toHaveLength(1);
	expect(f.pool().opencode).toBeUndefined();
	writeFileSync(join(f.home, ".hermes", "custom-alias"), "1");
	const custom = f.run([zen], { "opencode-zen": "fill_first" }, "opencode");
	expect(custom.status).toBe(0);
	expect(JSON.parse(custom.stdout).selectedProvider).toBeNull();
	const builtin = f.run([credential], {}, "anthropic");
	expect(builtin.status).toBe(0);
	expect(JSON.parse(builtin.stdout).selectedProvider).toBe("anthropic");
	const saved = readFileSync(f.auth, "utf8");
	expect(f.run([{ ...zen, providerId: "opencode" }], {}).status).toBe(1);
	expect(readFileSync(f.auth, "utf8")).toBe(saved);
});

test("removal recovers uncommitted ownership and retries strategy restoration", () => {
	const f = fixture();
	writeFileSync(join(f.home, ".hermes", "fail-after-write"), "1");
	const failed = f.run([credential], { anthropic: "round_robin" });
	expect(failed.status).toBe(1);
	expect(failed.stdout + failed.stderr).not.toContain(credential.apiKey);
	expect(existsSync(f.journal)).toBe(true);
	rmSync(join(f.home, ".hermes", "fail-after-write"));
	const removal = f.run([], { anthropic: "fill_first" });
	expect(removal.status).toBe(0);
	expect(JSON.parse(removal.stdout).strategyUpdates).toEqual({
		anthropic: { exists: true, value: "round_robin" },
	});
	expect(f.pool().anthropic).toEqual([f.userEntry]);
	expect(existsSync(f.journal)).toBe(true);
	const completed = f.run([], { anthropic: "round_robin" });
	expect(completed.status).toBe(0);
	expect(JSON.parse(completed.stdout).changed).toBe(false);
	expect(existsSync(f.journal)).toBe(false);
});

test("removal restores absent strategies and preserves the user's latest strategy", () => {
	const f = fixture();
	expect(f.run([credential], {}).status).toBe(0);
	const removal = f.run([], { anthropic: "fill_first" });
	expect(removal.status).toBe(0);
	expect(JSON.parse(removal.stdout).strategyUpdates).toEqual({ anthropic: { exists: false } });
	expect(f.run([], {}).status).toBe(0);
	expect(existsSync(f.journal)).toBe(false);

	expect(f.run([credential], { anthropic: "round_robin" }).status).toBe(0);
	const changedByUser = f.run([], { anthropic: "least_used" });
	expect(changedByUser.status).toBe(0);
	expect(JSON.parse(changedByUser.stdout).strategyUpdates).toEqual({});
	expect(f.pool().anthropic).toEqual([f.userEntry]);
	expect(existsSync(f.journal)).toBe(false);
});

test("invalid strategy ownership fails before mutating credentials", () => {
	const f = fixture();
	expect(f.run([credential], {}).status).toBe(0);
	writeFileSync(
		f.journal,
		JSON.stringify({ version: 1, strategies: { anthropic: { exists: true } } }),
	);
	const saved = readFileSync(f.auth, "utf8");
	const result = f.run([], { anthropic: "fill_first" });
	expect(result.status).toBe(1);
	expect(readFileSync(f.auth, "utf8")).toBe(saved);
});

test("conflicting or malformed native rows are preserved without adoption", () => {
	const f = fixture();
	const original = JSON.stringify({ anthropic: [{ ...f.userEntry, id: "clawdi-native-api-key" }] });
	writeFileSync(f.auth, original);
	expect(f.run([credential], {}).status).toBe(1);
	expect(readFileSync(f.auth, "utf8")).toBe(original);
	expect(existsSync(f.journal)).toBe(false);
	const malformed = JSON.stringify({
		anthropic: [{ source: "manual", access_token: "unidentified-key" }],
	});
	writeFileSync(f.auth, malformed);
	expect(f.run([credential], {}).status).toBe(1);
	expect(readFileSync(f.auth, "utf8")).toBe(malformed);
	expect(existsSync(f.journal)).toBe(false);
});

test("reports an owned key the installed Hermes pool rejected with 401 until rotation", () => {
	const venv = process.env.CLAWDI_TEST_HERMES_VENV;
	if (!venv) throw new Error("Run Hermes native tests through the Docker CLI test runner");
	const home = mkdtempSync(join(tmpdir(), "clawdi-native-rejected-"));
	roots.push(home);
	mkdirSync(join(home, ".hermes"), { recursive: true });
	const env = { ...process.env, HOME: home, HERMES_HOME: join(home, ".hermes") };
	const python = join(venv, "bin", "python");
	const sync = (apiKey: string) => {
		const result = spawnSync(python, ["-c", HERMES_NATIVE_CREDENTIALS_HELPER, home], {
			encoding: "utf8",
			timeout: 30_000,
			env,
			input: JSON.stringify({
				providers: [{ providerId: "deepseek", apiKey, baseUrl: "https://api.deepseek.com/v1" }],
				strategies: {},
				previousProviderIds: [],
			}),
		});
		expect(result.status).toBe(0);
		expect(result.stdout).not.toContain(apiKey);
		return JSON.parse(result.stdout).rejectedProviderIds;
	};
	// Never used: no status, so no claim either way about the key.
	expect(sync("first-key")).toEqual([]);
	const reject = spawnSync(
		python,
		[
			"-c",
			`from agent.credential_pool import load_pool
pool = load_pool("deepseek")
assert pool.select().id == "clawdi-native-api-key"
pool.mark_exhausted_and_rotate(status_code=401, credential_id="clawdi-native-api-key")`,
		],
		{ encoding: "utf8", timeout: 30_000, env },
	);
	expect(reject.status).toBe(0);
	const row = JSON.parse(readFileSync(join(home, ".hermes", "auth.json"), "utf8")).credential_pool
		.deepseek[0];
	expect(row).toMatchObject({ last_status: "exhausted", last_error_code: 401 });
	expect(sync("first-key")).toEqual(["deepseek"]);
	expect(sync("rotated-key")).toEqual([]);
});

test("every native Hermes route is a provider the installed Hermes resolves", () => {
	const venv = process.env.CLAWDI_TEST_HERMES_VENV;
	if (!venv) throw new Error("Run Hermes native tests through the Docker CLI test runner");
	const names = NATIVE_AI_PROVIDERS.flatMap((entry) => {
		const route = nativeAiProviderRuntime(entry, "hermes");
		const manifest = {
			runtimes: { hermes: { provider_ids: ["saved"] } },
			projection: {
				providers: {
					saved: {
						configurationMode: "native",
						nativeProvider: route.hermes.provider,
						type: route.type,
						baseUrl: route.base_url,
						apiMode: route.api_mode,
						runtimeEnvName: route.hermes.env,
						...(entry.id === "openai-codex"
							? { auth: { type: "agent_profile", tool: "codex", profile: "default" } }
							: { apiKeySecretRef: "secret://provider.saved.apiKey" }),
					},
				},
			},
		} as unknown as RuntimeManifest;
		return nativeProviderConnections(manifest, "hermes").map(
			({ routing }) => routing.hermes.provider,
		);
	});
	expect(names).toContain("fireworks");
	const home = mkdtempSync(join(tmpdir(), "clawdi-hermes-routes-"));
	try {
		const result = spawnSync(
			join(venv, "bin", "python"),
			[
				"-c",
				"import json, sys\nfrom hermes_cli.auth import resolve_provider\nfor name in json.load(sys.stdin):\n    assert resolve_provider(name) == name, name",
			],
			{
				encoding: "utf8",
				env: { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, ".hermes") },
				input: JSON.stringify(names),
			},
		);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
