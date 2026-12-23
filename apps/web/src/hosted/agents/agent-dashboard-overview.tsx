import { agentOverviewCopy, runtimeBrowserUiLabel } from "@clawdi/shared/view";
import { CopyButton } from "@/components/dashboard/add-agent-setup";
import { OverviewNavigationCard } from "@/components/dashboard/agent-overview-capabilities";
import type { HostedDeployment } from "@/hosted/billing/contracts";
import {
	deploymentRuntimeUiIsReady,
	deploymentRuntimeUiWithdrawn,
	deploymentWebChatIsUsable,
} from "@/hosted/deployment-status";
import { agentSectionLink } from "@/lib/agent-routes";
import { AGENT_SECTION_NAVIGATION_ITEMS } from "@/lib/navigation-model";

/** The example task from the public "Deploy a Cloud Agent" guide. */
const STARTER_TASK =
	"Turn these notes into a checklist: choose a date, invite the team, and prepare an agenda.";

export function AgentDashboardOverview({
	agentId,
	deployment,
	noSessionsYet = false,
}: {
	agentId: string;
	deployment: HostedDeployment;
	/** The session list loaded and is empty; unknown or failed lists must stay false. */
	noSessionsYet?: boolean;
}) {
	const runtime = deployment.resource.spec.runtime;
	const available = deploymentRuntimeUiIsReady(deployment);
	const withdrawn = deploymentRuntimeUiWithdrawn(deployment.resource.status);
	const item = AGENT_SECTION_NAVIGATION_ITEMS.console;
	return (
		<div data-hosted="true" className="min-w-0">
			<OverviewNavigationCard
				id="dashboard"
				title={agentOverviewCopy.chatOnWeb}
				description={
					withdrawn
						? `${runtimeBrowserUiLabel(runtime)} is unavailable. Your agent keeps running.`
						: runtimeBrowserUiLabel(runtime)
				}
				icon={item.icon}
				tint={item.tint}
				link={available ? agentSectionLink(agentId, "console") : null}
				disabled={!available}
				prominent
			>
				{noSessionsYet && deploymentWebChatIsUsable(deployment) ? (
					<div
						data-starter-task
						className="flex items-start gap-2 rounded-md border bg-background/60 py-2 pr-2 pl-3"
					>
						<div className="min-w-0 flex-1 text-sm">
							<p className="text-muted-foreground">Try this first task</p>
							<p>{STARTER_TASK}</p>
						</div>
						<CopyButton text={STARTER_TASK} label="Copy first task" />
					</div>
				) : null}
			</OverviewNavigationCard>
		</div>
	);
}
