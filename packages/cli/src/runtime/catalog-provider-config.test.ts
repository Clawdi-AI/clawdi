import { expect, test } from "bun:test";
import { parseDocument } from "yaml";
import { applyHostedHermesAiProviderProjection } from "./catalog-provider-config";

function removeCatalog(provider: string, previous = ["clawdi"]) {
	const model = { provider, default: "chat", context_length: 4096 };
	const sourceContent = JSON.stringify({
		model,
		providers: { clawdi: { key_env: "CLAWDI_AI_API_KEY" } },
	});
	const config = {
		context: { command: "unused", home: "/unused", cwd: "/unused" },
		path: "/unused/config.yaml",
		sourceContent,
		document: parseDocument(sourceContent),
		changed: false,
	};
	// Native credentials remain bound without an explicit catalog primary.
	applyHostedHermesAiProviderProjection(null, previous, config.context.home, config, true, true);
	return config.document.toJS();
}

test("removing a managed catalog clears its dangling Hermes selection even with native credentials", () => {
	expect(removeCatalog("custom:clawdi")).toEqual({ model: { context_length: 4096 } });
});

test("removing a catalog preserves an independent native or custom selection", () => {
	for (const provider of ["deepseek", "clawdi", "custom:other"]) {
		expect(removeCatalog(provider)).toEqual({
			model: { provider, default: "chat", context_length: 4096 },
		});
	}
});
