import { projectIdentityClasses as styles } from "@clawdi/shared/ui";
import {
	displayProjectName,
	identityFor,
	isProjectOwner,
	type ProjectAgentMetadata,
	type ProjectMetadata,
	projectAgentFor,
	projectAgentLabel,
	projectCompactKindText,
	projectSupportingText,
} from "@clawdi/shared/view";
import { Bot, FolderKanban, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { TruncatedText } from "@/components/truncated-text";
import { Badge } from "@/components/ui/badge";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

export function ProjectIdentity({
	project,
	agent,
	className,
	badges,
	showKind = true,
	showAccess = true,
	showAgent = true,
	showIcon = true,
	titleClassName,
}: {
	project: ProjectMetadata;
	agent?: ProjectAgentMetadata | null;
	className?: string;
	badges?: ReactNode;
	showKind?: boolean;
	showAccess?: boolean;
	showAgent?: boolean;
	showIcon?: boolean;
	titleClassName?: string;
}) {
	const projectAgent = showAgent && project.kind === "environment" ? agent : null;
	const agentLine = projectAgent ? projectAgentLabel(projectAgent) : null;
	const supportingText = projectSupportingText(project);
	return (
		<div className={cn(styles.root, className)}>
			{showIcon ? <ProjectIcon project={project} agent={agent} /> : null}
			<div className={styles.body}>
				<div className={styles.titleRow}>
					<span className={cn(styles.title, titleClassName)} title={displayProjectName(project)}>
						{displayProjectName(project)}
					</span>
					{showKind && project.kind ? <ProjectKindBadge kind={project.kind} /> : null}
					{badges}
					{showAccess ? <ProjectAccessBadge project={project} /> : null}
				</div>
				{supportingText || projectAgent ? (
					<div className={styles.supporting}>
						<TruncatedText className="min-w-0">{supportingText}</TruncatedText>
						{agentLine ? (
							<TruncatedText className="min-w-0" translate="no" title={`Agent: ${agentLine}`}>
								Agent: {agentLine}
							</TruncatedText>
						) : null}
					</div>
				) : null}
			</div>
		</div>
	);
}

function ProjectIcon({
	project,
	className,
}: {
	project: Pick<ProjectMetadata, "kind" | "name" | "slug">;
	agent?: ProjectAgentMetadata | null;
	className?: string;
}) {
	const meta = projectKindMeta(project.kind ?? "workspace");
	// Emoji avatar + vivid tile, deterministic per project name — so a list
	// of 100 projects reads as 100 different objects, not 100 folders.
	const id = identityFor(project.name ?? project.slug);
	return (
		<span className={cn(styles.icon, id.colorClasses, className)} title={meta.label}>
			{id.emoji}
		</span>
	);
}

function ProjectAccessBadge({
	project,
	className,
}: {
	project: Pick<ProjectMetadata, "is_owner">;
	className?: string;
}) {
	const owner = isProjectOwner(project);
	return (
		<Badge variant="outline" className={cn(styles.access, !owner && styles.viewer, className)}>
			{owner ? "Owner" : "Viewer"}
		</Badge>
	);
}

export function ProjectKindBadge({ kind, className }: { kind: string; className?: string }) {
	const meta = projectKindMeta(kind);
	const Icon = meta.icon;
	return (
		<Badge
			variant="outline"
			className={cn(styles.kind, meta.badgeClassName, className)}
			title={meta.description}
		>
			<Icon className={styles.kindIcon} />
			{meta.label}
		</Badge>
	);
}

export function ProjectCompactPicker({
	projects,
	agents,
	value,
	onValueChange,
	allowAll = false,
	allLabel = "All projects",
	allDescription = "Show every project you can read",
	placeholder = "Project",
	ariaLabel = "Project filter",
	disabled,
	className,
}: {
	projects: ProjectMetadata[];
	agents?: ProjectAgentMetadata[];
	value: string;
	onValueChange: (value: string) => void;
	allowAll?: boolean;
	allLabel?: string;
	allDescription?: string;
	placeholder?: string;
	ariaLabel?: string;
	disabled?: boolean;
	className?: string;
}) {
	const visibleProjects = projects.filter((project) => project.kind !== "personal");
	const selectedProject = visibleProjects.find((project) => project.id === value) ?? null;
	const agentsById = new Map((agents ?? []).map((agent) => [agent.id, agent]));
	const projectItems = [
		...(allowAll ? [{ value: "all", label: allLabel }] : []),
		...visibleProjects.flatMap((project) =>
			project.id ? [{ value: project.id, label: displayProjectName(project) }] : [],
		),
	];
	return (
		<Select
			items={projectItems}
			value={value}
			onValueChange={(nextValue) => {
				if (nextValue !== null) onValueChange(nextValue);
			}}
			disabled={disabled}
		>
			<SelectTrigger
				aria-label={ariaLabel}
				className={cn(
					"h-9 w-full min-w-0 justify-between border-border/80 bg-background/70 px-3 shadow-xs",
					className,
				)}
			>
				{selectedProject ? (
					<span className="flex min-w-0 items-center gap-2 text-left">
						<ProjectIcon project={selectedProject} className="mt-0 size-5 rounded-md" />
						<TruncatedText className="min-w-0 font-medium">
							{displayProjectName(selectedProject)}
						</TruncatedText>
						<span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
							{projectCompactKindText(selectedProject)}
						</span>
					</span>
				) : value === "all" && allowAll ? (
					<span className="flex min-w-0 items-center gap-2 text-left">
						<span className="flex size-5 shrink-0 items-center justify-center rounded-md border bg-muted/30 text-muted-foreground">
							<FolderKanban className="size-3" />
						</span>
						<TruncatedText className="font-medium">{allLabel}</TruncatedText>
					</span>
				) : (
					<SelectValue placeholder={placeholder} />
				)}
			</SelectTrigger>
			<SelectContent
				align="start"
				alignItemWithTrigger={false}
				className="w-(--anchor-width) min-w-[min(420px,calc(100vw-2rem))]"
			>
				{allowAll ? (
					<SelectItem value="all" className="py-2">
						<div className="flex min-w-0 items-center gap-2">
							<span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-muted/30 text-muted-foreground">
								<FolderKanban className="size-3.5" />
							</span>
							<div className="min-w-0">
								<div className="truncate font-medium" title={allLabel}>
									{allLabel}
								</div>
								<div className="truncate text-xs text-muted-foreground">{allDescription}</div>
							</div>
						</div>
					</SelectItem>
				) : null}
				{allowAll && visibleProjects.length > 0 ? <SelectSeparator /> : null}
				{visibleProjects.map((project) =>
					project.id ? (
						<SelectItem key={project.id} value={project.id} className="py-2">
							<ProjectIdentity
								project={project}
								agent={projectAgentFor(project, agentsById)}
								showAccess
								titleClassName="text-sm"
							/>
						</SelectItem>
					) : null,
				)}
			</SelectContent>
		</Select>
	);
}

export function projectKindMeta(kind: string): {
	label: string;
	groupLabel: string;
	description: string;
	icon: LucideIcon;
	iconClassName: string;
	badgeClassName: string;
} {
	if (kind === "workspace") {
		return {
			label: "Project",
			groupLabel: "Projects",
			description: "Project you create for a workflow, team, or shareable resources.",
			icon: FolderKanban,
			iconClassName: styles.kindSurface,
			badgeClassName: styles.kindSurface,
		};
	}
	if (kind === "environment") {
		return {
			label: "Workspace",
			groupLabel: "Agent workspaces",
			description: "Private workspace permanently used by one agent.",
			icon: Bot,
			iconClassName: styles.kindSurface,
			badgeClassName: styles.kindSurface,
		};
	}
	if (kind === "personal") {
		return {
			label: "Private resources",
			groupLabel: "Private resources",
			description: "Private library item.",
			icon: FolderKanban,
			iconClassName: styles.kindSurface,
			badgeClassName: styles.kindSurface,
		};
	}
	return {
		label: "Project",
		groupLabel: "Projects",
		description: "Resource bundle.",
		icon: FolderKanban,
		iconClassName: styles.kindFallback,
		badgeClassName: styles.kindFallback,
	};
}
