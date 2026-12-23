import { expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentDashboardOverview } from "@/hosted/agents/agent-dashboard-overview";
import { hostedDeploymentFixture } from "@/hosted/hosted-deployment.test-fixture";

function renderOverview(children: ReactNode) {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>{children}</RouterContextProvider>,
	);
}

test.each(["starting", "stopped", "failed", null, "running"] as const)(
	"keeps Dashboard visible and disabled without a usable runtime endpoint (%s)",
	(status) => {
		const deployment = hostedDeploymentFixture({ runtime: "hermes", status });
		const markup = renderOverview(
			<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} />,
		);
		expect(markup).toContain("Hermes Webapp");
		expect(markup).toContain("Chat on the web");
		expect(markup).not.toContain("Start Chat");
		expect(markup).not.toContain('role="status"');
		expect(markup).toContain('disabled=""');
		expect(markup).not.toContain("/console");
	},
);

test("current runtime degradation disables a retained endpoint", () => {
	const deployment = hostedDeploymentFixture({
		runtimeUiEndpoint: {
			runtime: "openclaw",
			role: "control_ui",
			url: "https://runtime.example/",
			auth_mode: "openclaw_token",
			browser_mode: "embedded_and_top_level",
			serving_ready: true,
			serving_reason: "Ok",
		},
	});
	if (!deployment.resource.status) throw new Error("Fixture must have a status");
	deployment.resource.status.conditions.push({
		type: "Degraded",
		status: "True",
		reason: "RuntimeHealthDegraded",
		message: "Runtime temporarily unavailable",
		observedGeneration: 1,
		lastTransitionTime: "2026-01-01T00:00:00Z",
	});
	const markup = renderOverview(
		<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} />,
	);
	expect(markup).toContain("OpenClaw Control UI");
	expect(markup).not.toContain('role="status"');
	expect(markup).not.toContain("Temporarily unavailable");
	expect(markup).toContain('disabled=""');
	expect(markup).not.toContain("/console");
});

function advisoryDeployment(reason: "ProviderConflict" | "RuntimeUiUnavailable") {
	return hostedDeploymentFixture({
		runtime: "hermes",
		runtimeUiEndpoint: {
			runtime: "hermes",
			role: "control_ui",
			url: "https://runtime.example/",
			auth_mode: "oidc",
			browser_session_url:
				"https://api.example.test/v2/deployments/hdep_fixture/hermes-oidc/session",
			access_revision: 1,
			browser_mode: "embedded_and_top_level",
			serving_ready: true,
			serving_reason: "Ok",
		},
		extraConditions: [
			{
				type: "Degraded",
				status: "True",
				reason,
				message: "Advisory",
				observedGeneration: 1,
				lastTransitionTime: "2026-01-01T00:00:00Z",
			},
		],
	});
}

test("a withdrawn dashboard is disabled with a short explanation while the agent keeps running", () => {
	const deployment = advisoryDeployment("RuntimeUiUnavailable");
	const markup = renderOverview(
		<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} />,
	);
	expect(markup).toContain("Hermes Webapp is unavailable. Your agent keeps running.");
	expect(markup).toContain('disabled=""');
	expect(markup).not.toContain("/console");
	expect(markup).not.toContain("Failed");
});

test("a provider conflict advisory keeps the dashboard available", () => {
	const deployment = advisoryDeployment("ProviderConflict");
	const markup = renderOverview(
		<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} />,
	);
	expect(markup).not.toContain("unavailable");
	expect(markup).not.toContain('disabled=""');
	expect(markup).toContain("/console");
});

const STARTER_TASK = "Turn these notes into a checklist";

test("an agent with no sessions yet offers one task to copy outside the chat link", () => {
	const deployment = advisoryDeployment("ProviderConflict");
	const markup = renderOverview(
		<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} noSessionsYet />,
	);
	const link = markup.slice(markup.indexOf("<a "), markup.indexOf("</a>"));
	expect(link).toContain("/console");
	expect(link).not.toContain(STARTER_TASK);
	expect(link).not.toContain("<button");
	expect(markup).toContain(STARTER_TASK);
	expect(markup).toContain('aria-label="Copy first task"');
});

test("the first task waits until the published chat is serving, while its link stays open", () => {
	const deployment = advisoryDeployment("ProviderConflict");
	if (!deployment.runtime_ui_endpoint) throw new Error("Fixture must have an endpoint");
	deployment.runtime_ui_endpoint.serving_ready = false;
	const markup = renderOverview(
		<AgentDashboardOverview agentId={deployment.agent_id} deployment={deployment} noSessionsYet />,
	);
	expect(markup).toContain("/console");
	expect(markup).not.toContain(STARTER_TASK);
});

test("the first task waits for a usable chat and a confirmed empty session list", () => {
	const ready = advisoryDeployment("ProviderConflict");
	const withdrawn = advisoryDeployment("RuntimeUiUnavailable");
	expect(
		renderOverview(<AgentDashboardOverview agentId={ready.agent_id} deployment={ready} />),
	).not.toContain(STARTER_TASK);
	expect(
		renderOverview(
			<AgentDashboardOverview agentId={withdrawn.agent_id} deployment={withdrawn} noSessionsYet />,
		),
	).not.toContain(STARTER_TASK);
});
