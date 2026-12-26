import type {
	AiProviderApiMode,
	AiProviderAuth,
	AiProviderCatalog,
	NativeAiProvider,
} from "@clawdi/shared";
import {
	CLAWDI_MANAGED_PROVIDER_ID,
	CLAWDI_MANAGED_V1_PROVIDER_ID,
	CLAWDI_MANAGED_V2_API_MODE,
	isClawdiManagedV2ProviderId,
	MANAGED_AI_PROVIDER_RUNTIME_ENV,
	nativeAiProviderForRuntime,
} from "@clawdi/shared";
import type { AgentPrimaryModel } from "../lib/ai-provider-projection";
import { MANAGED_EGRESS_PLACEHOLDER_VALUE } from "./egress-env";
import { isClawdiManagedProviderProjection } from "./hosted-egress-profiles";
import type { RuntimeManifest } from "./manifest-contract";

export type HostedAiProviderProjectionInput = {
	catalog: AiProviderCatalog;
	primaryModel: AgentPrimaryModel | null;
};

type HostedProviderProjection = NonNullable<
	NonNullable<RuntimeManifest["projection"]>["providers"]
>[string];

export interface NativeProviderConnection {
	id: string;
	routing: NativeAiProvider;
	auth: { kind: "api-key"; secretRef: string; envName: string } | { kind: "codex" };
}

// Hermes has no built-in provider for these saved connections: its resolve_provider()
// rejects the names (NousResearch/hermes-agent v1.0.3 and v1.1.1, hermes_cli/auth.py).
// They use Hermes' named `providers` entries instead. OpenClaw keeps its native plugins.
// Named entries cannot speak the Gemini protocol, so Gemini uses Google's documented
// OpenAI-compatible endpoint (https://ai.google.dev/gemini-api/docs/openai).
export const HERMES_NAMED_PROVIDERS: Readonly<
	Record<string, { baseUrl?: string; apiMode?: AiProviderApiMode }>
> = {
	togetherai: {},
	groq: {},
	mistral: {},
	gemini: {
		baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
		apiMode: "openai_chat",
	},
};

function hermesNamedProvider(input: HostedProviderProjection, runtimeName: string) {
	const provider = input.nativeProvider ?? "";
	return runtimeName === "hermes" &&
		input.configurationMode === "native" &&
		Object.hasOwn(HERMES_NAMED_PROVIDERS, provider)
		? HERMES_NAMED_PROVIDERS[provider]
		: undefined;
}

export interface CustomProviderConnection {
	credentialAuthority?: "native";
	cloudIdentity?: { providerUuid: string; incarnationId: string };
	initialize: boolean;
	id: string;
	baseUrl: string;
	apiMode: AiProviderApiMode;
	envName: string;
	secretRef: string;
}

export function customProviderConnections(
	manifest: RuntimeManifest,
	runtimeName: string,
): CustomProviderConnection[] {
	const entries = hostedProviderEntries(
		manifest.projection?.providers ?? {},
		runtimeName,
		manifest,
	).filter(
		([, input]) =>
			input.configurationMode === "connection" ||
			input.configurationMode === "custom" ||
			hermesNamedProvider(input, runtimeName) !== undefined,
	);
	return entries.map(([id, input]) => {
		const named = hermesNamedProvider(input, runtimeName);
		if (
			(runtimeName !== "openclaw" && runtimeName !== "hermes") ||
			(!named && (input.managed_by !== "user" || input.nativeProvider)) ||
			!input.apiKeySecretRef ||
			input.auth ||
			!input.baseUrl ||
			!input.apiMode ||
			input.status === "error"
		)
			throw new Error("Invalid custom provider connection");
		return {
			id,
			initialize: named !== undefined || input.configurationMode === "custom",
			cloudIdentity: input.cloudIdentity,
			credentialAuthority: input.credentialAuthority,
			baseUrl: named?.baseUrl ?? input.baseUrl,
			apiMode: named?.apiMode ?? input.apiMode,
			envName: hostedProviderRuntimeEnvName(id, input, runtimeName),
			secretRef: input.apiKeySecretRef,
		};
	});
}

/** Native credentials go directly from the manifest to their runtime adapter. */
export function nativeProviderConnections(
	manifest: RuntimeManifest,
	runtimeName: string,
): NativeProviderConnection[] {
	if (runtimeName !== "openclaw" && runtimeName !== "hermes") return [];
	return hostedProviderEntries(manifest.projection?.providers ?? {}, runtimeName, manifest)
		.filter(
			([, input]) =>
				input.configurationMode === "native" && !hermesNamedProvider(input, runtimeName),
		)
		.map(([id, input]) => {
			const codex = input.auth?.type === "agent_profile";
			const routing = nativeAiProviderForRuntime(
				runtimeName,
				input.nativeProvider ?? "",
				input.baseUrl ?? "",
				codex,
			);
			if (
				input.status === "error" ||
				!routing ||
				routing.type !== hostedProviderType(input) ||
				routing.api_mode !== hostedProviderApiMode(input)
			) {
				throw new Error("Invalid native provider runtime identity");
			}
			if (codex) return { id, routing, auth: { kind: "codex" as const } };
			if (!input.apiKeySecretRef)
				throw new Error("Native provider credential reference is unavailable");
			return {
				id,
				routing,
				auth: {
					kind: "api-key" as const,
					secretRef: input.apiKeySecretRef,
					envName: hostedProviderRuntimeEnvName(id, input, runtimeName),
				},
			};
		});
}

export function hostedProviderConfiguration(manifest: RuntimeManifest, runtimeName: string) {
	hostedProviderEnvironment(manifest, runtimeName, { validateOverlap: true });
	const native = nativeProviderConnections(manifest, runtimeName);
	const connections = customProviderConnections(manifest, runtimeName);
	const nativeIds = native.map(({ routing }) =>
		runtimeName === "hermes" ? routing.hermes.provider : routing.openclaw.provider,
	);
	const runtimeIds = [...nativeIds, ...connections.map((connection) => connection.id)];
	if (new Set(runtimeIds).size !== runtimeIds.length)
		throw new Error("Native provider credential identity is selected more than once");
	const catalog = agentTargetProjectionInput(hostedAiProviderCatalog(manifest, runtimeName));
	if (
		manifest.runtimes[runtimeName]?.providerMode === "unmanaged" &&
		(catalog || native.length > 0 || connections.length > 0)
	) {
		throw new Error(`runtime ${runtimeName} unmanaged provider mode has a provider projection`);
	}
	return { native, catalog, connections };
}

export function agentTargetProjectionInput(
	input: HostedAiProviderProjectionInput | null,
): HostedAiProviderProjectionInput | null {
	if (!input) return null;
	const providerIdMap = new Map<string, string>();
	const providers = input.catalog.providers.map((provider) => {
		if (provider.managed_by !== "clawdi") return provider;
		const id = isClawdiManagedV2ProviderId(provider.id)
			? CLAWDI_MANAGED_PROVIDER_ID
			: provider.id === CLAWDI_MANAGED_V1_PROVIDER_ID || provider.id.startsWith("clawdi-managed")
				? provider.id
				: CLAWDI_MANAGED_V1_PROVIDER_ID;
		providerIdMap.set(provider.id, id);
		return {
			...provider,
			id,
			api_mode: isClawdiManagedV2ProviderId(id) ? CLAWDI_MANAGED_V2_API_MODE : provider.api_mode,
		} satisfies AiProviderCatalog["providers"][number];
	});
	if (providerIdMap.size === 0) return input;
	const primaryProviderId = input.primaryModel
		? (providerIdMap.get(input.primaryModel.provider_id) ?? input.primaryModel.provider_id)
		: undefined;
	const chatProviderId = input.catalog.defaults?.chat_provider_id;
	const embeddingProviderId = input.catalog.defaults?.embedding_provider_id;
	return {
		catalog: {
			...input.catalog,
			providers,
			defaults: {
				...input.catalog.defaults,
				...(primaryProviderId
					? { chat_provider_id: primaryProviderId }
					: chatProviderId
						? { chat_provider_id: providerIdMap.get(chatProviderId) ?? chatProviderId }
						: {}),
				...(embeddingProviderId
					? {
							embedding_provider_id: providerIdMap.get(embeddingProviderId) ?? embeddingProviderId,
						}
					: {}),
			},
		},
		primaryModel:
			input.primaryModel && primaryProviderId
				? { ...input.primaryModel, provider_id: primaryProviderId }
				: null,
	};
}

export function hostedAiProviderCatalog(
	manifest: RuntimeManifest,
	runtimeName?: string,
): HostedAiProviderProjectionInput | null {
	const providers = manifest.projection?.providers;
	if (!providers || Object.keys(providers).length === 0) return null;
	const providerEntries = hostedProviderEntries(providers, runtimeName, manifest).filter(
		([, input]) =>
			input.configurationMode !== "native" &&
			input.configurationMode !== "connection" &&
			input.configurationMode !== "custom",
	);
	const requestedModel = hostedRuntimePrimaryModel(manifest, runtimeName);
	const primaryModel =
		requestedModel && providerEntries.some(([id]) => id === requestedModel.provider_id)
			? requestedModel
			: null;
	if (
		!primaryModel &&
		!providerEntries.every(
			([, provider]) =>
				provider.managed_by === "clawdi" &&
				provider.models?.length &&
				provider.models.every((model) => model.capabilities?.embeddings === true),
		)
	)
		return null;
	const entries = providerEntries
		.map(([id, input]) => {
			const baseUrl = input.baseUrl;
			const apiMode = hostedProviderApiMode(input);
			const apiKeySecretRef = input.apiKeySecretRef ?? undefined;
			const runtimeEnvName = hostedProviderRuntimeEnvName(id, input, runtimeName);
			if (input.status === "error") return null;
			if (!baseUrl) return null;
			const auth = hostedProviderAuth(input, Boolean(apiKeySecretRef));
			if (!auth) return null;
			const models = hostedProviderModels(
				input,
				id === primaryModel?.provider_id ? primaryModel : null,
			);
			return {
				id,
				type: hostedProviderType(input),
				base_url: baseUrl,
				api_mode: apiMode,
				managed_by: input.managed_by,
				auth,
				runtime_env_name: apiKeySecretRef || auth.type !== "none" ? runtimeEnvName : undefined,
				models,
			};
		})
		.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
	if (entries.length === 0) return null;
	const embeddingProvider = entries.find((provider) =>
		provider.models.some((model) => model.capabilities?.embeddings === true),
	);
	return {
		catalog: {
			schema_version: 1,
			providers: entries,
			defaults: {
				...(primaryModel ? { chat_provider_id: primaryModel.provider_id } : {}),
				...(embeddingProvider ? { embedding_provider_id: embeddingProvider.id } : {}),
			},
		},
		primaryModel,
	};
}

function hostedProviderEntries(
	providers: Record<string, HostedProviderProjection>,
	runtimeName?: string,
	manifest?: RuntimeManifest,
): Array<[string, HostedProviderProjection]> {
	if (!runtimeName) {
		return Object.entries(providers).sort(([left], [right]) => left.localeCompare(right));
	}
	const providerIds = manifest?.runtimes?.[runtimeName]?.provider_ids ?? [];
	return providerIds
		.filter((providerId) => Object.hasOwn(providers, providerId))
		.map((providerId) => [providerId, providers[providerId]]);
}

function hostedRuntimePrimaryModel(
	manifest: RuntimeManifest,
	runtimeName: string | undefined,
): AgentPrimaryModel | null {
	const runtime = runtimeName ? manifest.runtimes[runtimeName] : undefined;
	return runtime?.primary_model ?? null;
}

function hostedProviderModels(
	input: HostedProviderProjection,
	primaryModel: AgentPrimaryModel | null,
): NonNullable<AiProviderCatalog["providers"][number]["models"]> {
	const providerApiMode = hostedProviderApiMode(input);
	// The manifest is the only source: the hosted control plane already
	// intersected curation with Sub2API inventory and froze the result with its
	// facts. Anything not in it is not offered.
	const models = [...(input.models ?? [])];
	if (input.model && !models.some((model) => model.id === input.model)) {
		models.unshift({ id: input.model, api_mode: providerApiMode });
	}
	if (primaryModel && !models.some((model) => model.id === primaryModel.model)) {
		models.unshift({ id: primaryModel.model, api_mode: providerApiMode });
	}
	return models.filter(
		(model, index, entries) => entries.findIndex((entry) => entry.id === model.id) === index,
	);
}

function hostedProviderApiMode(
	input: HostedProviderProjection,
): AiProviderCatalog["providers"][number]["api_mode"] {
	return input.apiMode ?? "openai_chat";
}

function hostedProviderType(
	input: HostedProviderProjection,
): AiProviderCatalog["providers"][number]["type"] {
	return input.type ?? "custom_openai_compatible";
}

function hostedProviderAuth(
	input: HostedProviderProjection,
	hasApiKeySecretRef: boolean,
): AiProviderAuth | null {
	const auth = input.auth;
	if (auth) {
		if (auth.type === "agent_profile" && auth.tool === "codex" && auth.profile) {
			return { type: "agent_profile", tool: "codex", profile: auth.profile };
		}
		if (auth.type === "api_key" || auth.type === "secret_ref") {
			if (hasApiKeySecretRef) {
				return { type: "api_key", source: "managed" };
			}
			return null;
		}
		if (auth.type !== "none") return null;
	}
	if (hasApiKeySecretRef) {
		return { type: "api_key", source: "managed" };
	}
	if (hostedProviderRequiresApiKey(input)) {
		return null;
	}
	return { type: "none" };
}

export function hostedProviderRequiresApiKey(input: Record<string, unknown>): boolean {
	if (input.apiKeyRequired === true) return true;
	const auth = recordValue(input.auth);
	return auth?.type === "api_key" || auth?.type === "secret_ref";
}

function hostedProviderRuntimeEnvName(
	providerId: string,
	input: HostedProviderProjection,
	runtimeName?: string,
): string {
	if (
		(runtimeName === "openclaw" || runtimeName === "hermes") &&
		isClawdiManagedProviderProjection(input)
	) {
		return MANAGED_AI_PROVIDER_RUNTIME_ENV;
	}
	if (
		input.configurationMode === "native" &&
		(runtimeName === "openclaw" || runtimeName === "hermes")
	) {
		const native = nativeAiProviderForRuntime(
			runtimeName,
			input.nativeProvider ?? "",
			input.baseUrl ?? "",
			input.auth?.type === "agent_profile",
		);
		if (!native) throw new Error("Invalid native provider runtime identity");
		const env = runtimeName === "hermes" ? native.hermes.env : native.runtime_env_name;
		if (input.runtimeEnvName && input.runtimeEnvName !== env)
			throw new Error("Invalid native provider credential environment");
		return env;
	}
	const raw = input.runtimeEnvName;
	if (raw && isEnvKey(raw)) return raw;
	return `CLAWDI_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

interface HostedProviderEnvironment {
	placeholderEnv: Record<string, string>;
	configEnv: Record<string, string>;
	secretEnv: Record<string, string>;
}

export function hostedProviderEnvironment(
	manifest: RuntimeManifest,
	runtimeName?: string,
	options: { validateOverlap?: boolean } = {},
): HostedProviderEnvironment {
	const placeholderEnv: Record<string, string> = {};
	const configEnv: Record<string, string> = {};
	const secretEnv: Record<string, string> = {};
	const envOwners = new Map<string, string>();
	for (const [providerId, provider] of hostedProviderEntries(
		manifest.projection?.providers ?? {},
		runtimeName,
		manifest,
	)) {
		if (provider.configurationMode === "native" && runtimeName === "hermes") {
			const native = nativeAiProviderForRuntime(
				runtimeName,
				provider.nativeProvider ?? "",
				provider.baseUrl ?? "",
				provider.auth?.type === "agent_profile",
			);
			if (!native) throw new Error("Invalid Hermes native credential routing");
			if (native.hermes.base_url_env) configEnv[native.hermes.base_url_env] = native.base_url;
		}
		if (!provider.apiKeySecretRef) continue;
		const runtimeEnvName = hostedProviderRuntimeEnvName(providerId, provider, runtimeName);
		if (!isEnvKey(runtimeEnvName)) continue;
		const owner = envOwners.get(runtimeEnvName);
		if (owner && owner !== providerId)
			throw new Error(
				`runtime ${runtimeName ?? "default"} credential environment ${runtimeEnvName} has multiple providers`,
			);
		envOwners.set(runtimeEnvName, providerId);
		if (provider.credentialAuthority === "native") continue;
		if (isClawdiManagedProviderProjection(provider)) {
			placeholderEnv[runtimeEnvName] = MANAGED_EGRESS_PLACEHOLDER_VALUE;
		} else {
			secretEnv[runtimeEnvName] = provider.apiKeySecretRef;
		}
	}
	if (options.validateOverlap) {
		assertNoProviderEnvOverlap(runtimeName ?? "default", placeholderEnv, secretEnv);
	}
	return { placeholderEnv, configEnv, secretEnv };
}

function assertNoProviderEnvOverlap(
	runtimeName: string,
	placeholderEnv: Record<string, string>,
	secretEnv: Record<string, string>,
): void {
	for (const envName of Object.keys(placeholderEnv)) {
		if (secretEnv[envName] === undefined) continue;
		throw new Error(
			`runtime ${runtimeName} provider env ${envName} is both managed and BYOK-backed`,
		);
	}
}

type RuntimeProviderSettings = RuntimeManifest["runtimes"][string]["run"];
type RuntimeServiceProviderSettings = NonNullable<
	RuntimeManifest["runtimes"][string]["services"]
>[string];

export function mergeRuntimeEnvWithProviderPlaceholders(
	runtimeName: string,
	settings: RuntimeServiceProviderSettings,
	providerEnv: Record<string, string>,
	serviceName: string,
): RuntimeServiceProviderSettings;
export function mergeRuntimeEnvWithProviderPlaceholders(
	runtimeName: string,
	settings: RuntimeProviderSettings,
	providerEnv: Record<string, string>,
): RuntimeProviderSettings;
export function mergeRuntimeEnvWithProviderPlaceholders(
	runtimeName: string,
	settings: RuntimeProviderSettings | RuntimeServiceProviderSettings,
	providerEnv: Record<string, string>,
	serviceName?: string,
): RuntimeProviderSettings | RuntimeServiceProviderSettings {
	if (Object.keys(providerEnv).length === 0) return settings;
	const userEnv = settings?.env ?? {};
	for (const envName of Object.keys(providerEnv)) {
		if (settings?.secretEnv?.[envName] !== undefined) {
			throw new Error(
				`runtime ${runtimeName}${serviceName ? ` service ${serviceName}` : ""} provider placeholder ${envName} conflicts with secretEnv`,
			);
		}
	}
	return {
		...(settings ?? {}),
		prependPath: settings?.prependPath ?? [],
		env: { ...userEnv, ...providerEnv },
	};
}

function recordValue(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function isEnvKey(value: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}
