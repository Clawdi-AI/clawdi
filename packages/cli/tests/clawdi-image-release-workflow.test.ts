import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import {
	calculateClawdiImageRevisions,
	classifyClawdiImageRelease,
} from "../../../scripts/clawdi-image-release-plan";

interface WorkflowStep {
	env?: Record<string, string>;
	id?: string;
	if?: string;
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
}

interface WorkflowJob {
	env?: Record<string, string>;
	concurrency?: unknown;
	if?: string;
	name?: string;
	needs?: string;
	outputs?: Record<string, string>;
	"runs-on"?: string;
	steps?: WorkflowStep[];
}

interface WorkflowDocument {
	concurrency?: Record<string, unknown>;
	jobs: Record<string, WorkflowJob>;
	permissions?: Record<string, string>;
	on?: {
		push?: { branches?: string[]; paths?: string[] };
		workflow_run?: { branches?: string[]; types?: string[]; workflows?: string[] };
		workflow_dispatch?: {
			inputs?: Record<string, { description?: string }>;
		};
	};
}

const backendCiSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/backend-ci.yml"),
	"utf8",
);
const backendCi = parse(backendCiSource) as WorkflowDocument;
const imageReleaseSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/clawdi-image-release.yml"),
	"utf8",
);
const imageRelease = parse(imageReleaseSource) as WorkflowDocument;
const clawdiReleaseSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/clawdi-release.yml"),
	"utf8",
);
const clawdiRelease = parse(clawdiReleaseSource) as WorkflowDocument;
const cliPublishSource = readFileSync(
	resolve(import.meta.dir, "../../../.github/workflows/cli-publish.yml"),
	"utf8",
);
const backendDockerfile = readFileSync(
	resolve(import.meta.dir, "../../../backend/Dockerfile"),
	"utf8",
);
const backendMainSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/app/main.py"),
	"utf8",
);
const backendPackageSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/pyproject.toml"),
	"utf8",
);
const backendTestSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/tests/test_smoke.py"),
	"utf8",
);
const channelWorkerSource = readFileSync(
	resolve(import.meta.dir, "../../../backend/app/workers/channels.py"),
	"utf8",
);
const deployConfigSource = readFileSync(
	resolve(import.meta.dir, "../../../config/deploy.yml"),
	"utf8",
);
const releaseRunbook = readFileSync(
	resolve(import.meta.dir, "../../../docs/runbooks/release.md"),
	"utf8",
);
const repoRoot = resolve(import.meta.dir, "../../..");
const lockfileSource = readFileSync(resolve(repoRoot, "bun.lock"), "utf8");
const cliPackageSource = readFileSync(resolve(repoRoot, "packages/cli/package.json"), "utf8");
const cliVersion = (JSON.parse(cliPackageSource) as { version: string }).version;
const releaseClassifierSource = readFileSync(
	resolve(repoRoot, "scripts/clawdi-image-release-plan.ts"),
	"utf8",
);

interface ReleaseRun {
	id: number;
	status: string;
	conclusion: string | null;
	event?: string;
	head_sha?: string;
}

interface DeployJob {
	name: string;
	conclusion: string;
	completed_at?: string;
}

async function resolveDeploymentAuthority(
	pages: ReleaseRun[][],
	jobsByRun: Map<number, DeployJob[]>,
) {
	const outputs: Record<string, string> = {};
	const failures: string[] = [];
	const runRequests: Record<string, unknown>[] = [];
	const jobRequests: Record<string, unknown>[] = [];
	const authority = imageRelease.jobs.build?.steps?.find(
		(step) => step.id === "deployment-authority",
	);
	expect(typeof authority?.with?.script).toBe("string");
	await runInNewContext(
		`(async () => {\n${authority?.with?.script}\n})()`,
		{
			context: { repo: { owner: "Clawdi-AI", repo: "clawdi" } },
			github: {
				rest: {
					actions: {
						listWorkflowRuns: async (params: { page: number } & Record<string, unknown>) => {
							runRequests.push(params);
							const runs = pages[params.page - 1];
							if (!runs) throw new Error(`Unexpected workflow page ${params.page}`);
							return { data: { workflow_runs: runs } };
						},
						listJobsForWorkflowRun: async (
							params: { run_id: number } & Record<string, unknown>,
						) => {
							jobRequests.push(params);
							const jobs = jobsByRun.get(params.run_id);
							if (!jobs) throw new Error(`Unexpected jobs request for run ${params.run_id}`);
							return { data: { jobs } };
						},
					},
				},
			},
			core: {
				setOutput: (name: string, value: string) => {
					outputs[name] = value;
				},
				setFailed: (message: string) => {
					failures.push(message);
				},
			},
		},
		{ timeout: 1000 },
	);
	return { outputs, failures, runRequests, jobRequests };
}

describe("release deployment authority lookup", () => {
	const successfulRun: ReleaseRun = {
		id: 1,
		status: "completed",
		conclusion: "success",
		event: "workflow_run",
		head_sha: "a".repeat(40),
	};
	const deployedSha = "c".repeat(40);
	const deployJob: DeployJob = {
		name: `deploy-vps ${deployedSha}`,
		conclusion: "success",
		completed_at: "2026-10-09T12:00:00Z",
	};

	test("filters successful completed runs locally and selects the latest deployment in the page", async () => {
		const result = await resolveDeploymentAuthority(
			[
				[
					{ id: 6, status: "completed", conclusion: "failure" },
					{ id: 5, status: "in_progress", conclusion: null },
					{ id: 4, status: "in_progress", conclusion: "success" },
					{ ...successfulRun, id: 3 },
					{ ...successfulRun, id: 2 },
					{ ...successfulRun, event: "workflow_dispatch" },
				],
			],
			new Map([
				[3, [{ ...deployJob, conclusion: "skipped" }]],
				[
					2,
					[
						{
							...deployJob,
							name: `deploy-vps ${"b".repeat(40)}`,
							completed_at: "2026-10-09T11:00:00Z",
						},
					],
				],
				[1, [deployJob]],
			]),
		);

		expect(result.outputs).toEqual({ found: "true", base_sha: deployedSha });
		expect(result.failures).toEqual([]);
		expect(result.runRequests).toEqual([
			{
				owner: "Clawdi-AI",
				repo: "clawdi",
				workflow_id: "clawdi-image-release.yml",
				per_page: 20,
				page: 1,
			},
		]);
		expect(result.jobRequests.map((request) => request.run_id)).toEqual([3, 2, 1]);
		expect(result.jobRequests[0]).toEqual({
			owner: "Clawdi-AI",
			repo: "clawdi",
			run_id: 3,
			filter: "latest",
			per_page: 100,
		});
	});

	test("paginates past runs without deployments and stops after the first page with authority", async () => {
		const firstPage = Array.from({ length: 20 }, (_, index) => ({
			...successfulRun,
			id: 40 - index,
		}));
		const secondPage = Array.from({ length: 20 }, (_, index) => ({
			...successfulRun,
			id: 20 - index,
		}));
		const jobs = new Map<number, DeployJob[]>(
			[...firstPage, ...secondPage].map((run) => [run.id, []]),
		);
		jobs.set(20, [deployJob]);
		const result = await resolveDeploymentAuthority([firstPage, secondPage], jobs);

		expect(result.outputs).toEqual({ found: "true", base_sha: deployedSha });
		expect(result.failures).toEqual([]);
		expect(result.runRequests.map((request) => request.page)).toEqual([1, 2]);
		for (const request of result.runRequests) expect(request).not.toHaveProperty("status");
	});

	test("reports no authority after exhausting unfiltered pages", async () => {
		const firstPage = Array.from({ length: 20 }, (_, index) => ({
			id: 20 - index,
			status: "completed",
			conclusion: "failure",
		}));
		const result = await resolveDeploymentAuthority([firstPage, []], new Map());

		expect(result.outputs).toEqual({ found: "false" });
		expect(result.failures).toEqual([]);
		expect(result.runRequests.map((request) => request.page)).toEqual([1, 2]);
		expect(result.jobRequests).toEqual([]);
	});

	test("keeps legacy automatic SHA authority while skipping plain manual deploy jobs", async () => {
		const legacyJob = { ...deployJob, name: "deploy-vps" };
		const result = await resolveDeploymentAuthority(
			[[{ ...successfulRun, id: 2, event: "workflow_dispatch" }, successfulRun]],
			new Map([
				[2, [legacyJob]],
				[1, [legacyJob]],
			]),
		);

		expect(result.outputs).toEqual({ found: "true", base_sha: successfulRun.head_sha });
		expect(result.failures).toEqual([]);
	});

	test.each([
		{ jobs: [deployJob, deployJob], error: "Release run 1 has ambiguous deploy-vps history" },
		{
			jobs: [{ ...deployJob, name: "deploy-vps invalid" }],
			error: "Release run 1 has invalid named deployment authority",
		},
		{
			jobs: [{ ...deployJob, completed_at: undefined }],
			error: "Release run 1 has invalid deployment authority metadata",
		},
	])("rejects invalid authority: $error", async ({ jobs, error }) => {
		const result = await resolveDeploymentAuthority([[successfulRun]], new Map([[1, jobs]]));

		expect(result.outputs).toEqual({});
		expect(result.failures).toEqual([error]);
	});

	test("rejects equal latest deployment completion times within the authority page", async () => {
		const result = await resolveDeploymentAuthority(
			[[{ ...successfulRun, id: 2 }, successfulRun]],
			new Map([
				[2, [deployJob]],
				[1, [{ ...deployJob, name: `deploy-vps ${"b".repeat(40)}` }]],
			]),
		);

		expect(result.outputs).toEqual({});
		expect(result.failures).toEqual(["Latest successful deploy-vps authority is ambiguous"]);
	});
});

describe("backend image release workflow contract", () => {
	test("keeps manual GitHub releases on the runner that supplies GitHub CLI", () => {
		const releaseJob = clawdiRelease.jobs.release;
		const createRelease = releaseJob?.steps?.find((step) => step.name === "Create Clawdi release");

		expect(releaseJob?.["runs-on"]).toBe("ubuntu-latest");
		expect(createRelease?.run).toContain('gh release view "$TAG"');
		expect(createRelease?.run).toContain(`gh "${"$"}{args[@]}"`);
	});

	test("routes changes through the bounded git fallback", () => {
		const steps = backendCi.jobs.changes?.steps ?? [];

		expect(backendCi.permissions).toEqual({ contents: "read" });
		expect(steps.find((step) => step.uses === "actions/checkout@v7")?.with).toEqual({
			"fetch-depth": 1,
		});
		expect(steps.find((step) => step.id === "filter")?.with).toMatchObject({
			token: "",
			base: `\${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.event.before }}`,
			ref: `\${{ github.event_name == 'push' && github.sha || '' }}`,
		});
	});

	test("keeps Python governance out of sidecar-only changes", () => {
		const filterStep = backendCi.jobs.changes?.steps?.find((step) => step.id === "filter");
		const filters = String(filterStep?.with?.filters);
		const backendFilter = filters.slice(filters.indexOf("backend:\n"), filters.indexOf("test:\n"));

		expect(backendCi.jobs["lint-and-typecheck"]?.if).toBe(
			"needs.changes.outputs.backend == 'true'",
		);
		for (const path of [
			"backend/**/*.py",
			"packages/shared/src/api/api.generated.ts",
			"scripts/openapi-typescript.sh",
			"config/deploy.yml",
			"tools/openapi-typescript/**",
		]) {
			expect(backendFilter).toContain(`- "${path}"`);
		}
		for (const path of [
			"packages/whatsapp-baileys-sidecar/**",
			"scripts/deploy-whatsapp-sidecar.sh",
			"package.json",
			"bun.lock",
		]) {
			expect(backendFilter).not.toContain(`- "${path}"`);
		}
	});

	test("always starts the Backend CI release gate and only cancels superseded PR runs", () => {
		expect(backendCi.on?.push).toEqual({ branches: ["main"] });
		expect(backendCi.concurrency?.["cancel-in-progress"]).toBe(
			`\${{ github.event_name == 'pull_request' }}`,
		);
	});

	test("compares the exact Backend CI head against cumulative successful deployment authority", () => {
		expect(imageRelease.on?.workflow_run).toEqual({
			workflows: ["Backend CI"],
			types: ["completed"],
			branches: ["main"],
		});
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.conclusion == 'success'",
		);
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.head_branch == 'main'",
		);

		const resolveSourceRef = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Resolve source ref",
		);
		expect(resolveSourceRef?.run).toContain(`ref="\${{ github.event.workflow_run.head_sha }}"`);
		const buildCheckout = imageRelease.jobs.build?.steps?.find(
			(step) => step.uses === "actions/checkout@v7",
		);
		expect(buildCheckout?.with?.ref).toBe(`\${{ steps.source-ref.outputs.ref }}`);
		expect(imageRelease.jobs.build?.steps?.find((step) => step.id === "rev")?.run).toContain(
			"git rev-parse HEAD",
		);
		const authority = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Resolve last successful deployment authority",
		);
		expect(authority?.uses).toBe("actions/github-script@v9");
		expect(authority?.with?.retries).toBe(3);
		const authorityScript = String(authority?.with?.script ?? "");
		expect(authorityScript).toContain("listWorkflowRuns");
		expect(authorityScript).not.toContain('status: "success"');
		expect(authorityScript).toContain('run.status !== "completed" || run.conclusion !== "success"');
		expect(authorityScript).toContain("per_page: 20");
		expect(authorityScript).not.toContain("github.paginate");
		expect(authorityScript).toContain("listJobsForWorkflowRun");
		expect(authorityScript).toContain('job.name.startsWith("deploy-vps ")');
		expect(authorityScript).toContain('deploy.conclusion !== "success"');
		expect(authorityScript).toContain('run.event === "workflow_run" ? run.head_sha : undefined');
		expect(authorityScript).toContain(
			"if (!namedSha && legacyAutomaticSha === undefined) continue",
		);
		expect(authorityScript).toContain('deploy.name !== "deploy-vps" && !namedSha');
		expect(authorityScript).toContain("right.completedAt.localeCompare(left.completedAt)");
		expect(authorityScript).toContain('core.setOutput("base_sha", deployed[0].sha)');
		expect(authorityScript).not.toContain("github.event.before");
		const releasePlan = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Resolve image release plan",
		);
		expect(releasePlan?.run).toContain("bun run scripts/whatsapp-sidecar-deployment-revision.ts");
		expect(releasePlan?.run).toContain('test "$(jq -r .headSha "$plan")"');
		expect(releasePlan?.run).toContain('git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA"');
		expect(releasePlan?.run).toContain('if [ "$AUTHORITY_FOUND" != true ]');
		expect(releasePlan?.run).toContain("No unambiguous successful deployment authority was found");
		expect(releasePlan?.run).toContain("release_required=true");
		const revisionStepIndex = imageRelease.jobs.build?.steps?.indexOf(releasePlan ?? {});
		const setupBunIndex = imageRelease.jobs.build?.steps?.findIndex(
			(step) => step.uses === "oven-sh/setup-bun@v2",
		);
		expect(setupBunIndex).toBeGreaterThanOrEqual(0);
		expect(revisionStepIndex).toBeGreaterThan(setupBunIndex ?? -1);

		const backendBuild = imageRelease.jobs.build?.steps?.find(
			(step) => step.name === "Build and push backend image",
		);
		expect(backendBuild?.if).toBe("steps.release-plan.outputs.release_required == 'true'");
		expect(imageReleaseSource).toContain(
			`tags: \${{ env.BACKEND_IMAGE_NAME }}:\${{ steps.rev.outputs.sha }}`,
		);

		const deployCheckout = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.uses === "actions/checkout@v7",
		);
		expect(imageRelease.jobs["deploy-vps"]?.name).toBe(
			`deploy-vps \${{ needs.build.outputs.image_tag }}`,
		);
		expect(deployCheckout?.with?.ref).toBe(`\${{ needs.build.outputs.image_tag }}`);
		expect(imageReleaseSource).toContain("scripts/deploy-backend.sh");
		expect(releaseRunbook).toContain("commit-addressed OCI image tag");
		expect(releaseRunbook).toContain("tags remain mutable");
		expect(releaseRunbook).not.toContain("immutable OCI image tag");
	});

	test("keeps CLI and release orchestration outside every automatic image release input", () => {
		const baseline = calculateClawdiImageRevisions(repoRoot);
		const probeVersion = `${cliVersion}-image-release-probe`;
		const head = calculateClawdiImageRevisions(
			repoRoot,
			new Map([
				[
					"packages/cli/package.json",
					replaceOnce(
						cliPackageSource,
						`"version": "${cliVersion}"`,
						`"version": "${probeVersion}"`,
					),
				],
				[
					"bun.lock",
					replaceOnce(lockfileSource, `"version": "${cliVersion}"`, `"version": "${probeVersion}"`),
				],
				[
					".github/workflows/clawdi-image-release.yml",
					replaceOnce(
						imageReleaseSource,
						'workflow_id: "clawdi-image-release.yml"',
						'workflow_id: "clawdi-image-release-probe.yml"',
					),
				],
				["scripts/clawdi-image-release-plan.ts", `${releaseClassifierSource}\n// probe\n`],
			]),
		);
		const plan = classifyClawdiImageRelease({
			base: baseline,
			baseSha: "a".repeat(40),
			head,
			headSha: "b".repeat(40),
		});

		expect(head).toEqual(baseline);
		expect(plan.changed).toEqual({ backend: false, deployment: false, sidecar: false });
		expect(plan.releaseRequired).toBe(false);

		const releaseGate = "steps.release-plan.outputs.release_required == 'true'";
		expect(
			imageRelease.jobs.build?.steps?.some(
				(step) => step.uses === "./.github/actions/setup-docker-hub-mirror",
			),
		).toBe(true);
		for (const name of [
			"Build and push backend image",
			"Build and push WhatsApp sidecar image",
			"Resolve OCI label metadata",
		]) {
			expect(imageRelease.jobs.build?.steps?.find((step) => step.name === name)?.if).toBe(
				releaseGate,
			);
		}
		expect(imageRelease.jobs["deploy-vps"]?.if).toBe(
			"needs.build.outputs.release_required == 'true'",
		);
	});

	test("resumes partial CLI drafts without replacing verified assets", () => {
		expect(cliPublishSource).toContain("--json assets,isDraft,targetCommitish");
		expect(cliPublishSource).toContain('createHash("sha256")');
		expect(cliPublishSource).toContain("matches[0].digest !== digest || matches[0].size !== size");
		expect(cliPublishSource).toContain('if [ -n "$missing_assets" ]; then');
		expect(cliPublishSource).toContain(`gh release upload "$tag" "\${assets_to_upload[@]}"`);
		expect(cliPublishSource).not.toContain("--clobber");
	});

	test("classifies the deploy-vps execution contract without circular release authority", () => {
		const baseline = calculateClawdiImageRevisions(repoRoot);
		const changedCommand = calculateClawdiImageRevisions(
			repoRoot,
			new Map([
				[
					".github/workflows/clawdi-image-release.yml",
					replaceOnce(
						imageReleaseSource,
						"scripts/deploy-backend.sh",
						"scripts/deploy-backend.sh --verbose",
					),
				],
			]),
		);

		expect(changedCommand.backend).toBe(baseline.backend);
		expect(changedCommand.sidecar).toBe(baseline.sidecar);
		expect(changedCommand.deployment).not.toBe(baseline.deployment);
		expect(
			imageRelease.jobs["deploy-vps"]?.steps?.some(
				(step) => step.uses === "./.github/actions/setup-bun-ci",
			),
		).toBe(true);
	});

	test("matches the explicit backend Docker COPY and ignore contract", () => {
		expect(backendDockerfile).toContain(
			"RUN uv sync --frozen --no-dev --no-install-project --extra mem0",
		);
		expect(backendPackageSource).toMatch(/^mem0 = \["mem0ai==\d+\.\d+\.\d+"\]$/m);

		const baseline = calculateClawdiImageRevisions(repoRoot);
		const ignored = calculateClawdiImageRevisions(
			repoRoot,
			new Map([
				["package.json", `${readFileSync(resolve(repoRoot, "package.json"), "utf8")}\n`],
				["bun.lock", `${lockfileSource}\n`],
				["backend/tests/test_smoke.py", `${backendTestSource}\n# probe\n`],
			]),
		);
		expect(ignored.backend).toBe(baseline.backend);
		const routingPath = "packages/shared/src/native-ai-providers.json";
		const routingChanged = calculateClawdiImageRevisions(
			repoRoot,
			new Map([[routingPath, `${readFileSync(resolve(repoRoot, routingPath), "utf8")}\n`]]),
		);
		expect(routingChanged.backend).not.toBe(baseline.backend);
		expect(routingChanged.deployment).toBe(baseline.deployment);
		expect(routingChanged.sidecar).toBe(baseline.sidecar);

		for (const [path, source] of [
			["backend/Dockerfile", backendDockerfile],
			["backend/pyproject.toml", backendPackageSource],
			["backend/app/main.py", backendMainSource],
		] as const) {
			const changed = calculateClawdiImageRevisions(
				repoRoot,
				new Map([[path, `${source}\n# image-input-probe\n`]]),
			);
			expect(changed.backend).not.toBe(baseline.backend);
		}
		expect(() =>
			calculateClawdiImageRevisions(
				repoRoot,
				new Map([
					[
						"backend/Dockerfile",
						replaceOnce(
							backendDockerfile,
							"COPY backend/pyproject.toml",
							"COPY package.json /tmp/package.json\nCOPY backend/pyproject.toml",
						),
					],
				]),
			),
		).toThrow("backend Docker COPY contract changed");
	});

	test("admits privileged workflow_run releases only from same-repository pushes", () => {
		expect(imageRelease.jobs.build?.if).toContain("github.event.workflow_run.event == 'push'");
		expect(imageRelease.jobs.build?.if).toContain(
			"github.event.workflow_run.head_repository.full_name == github.repository",
		);
		expect(releaseRunbook).toMatch(
			/a `workflow_run` workflow can access secrets and write\s+tokens/,
		);
		expect(releaseRunbook).toContain("events-that-trigger-workflows.md#workflow_run");
	});

	test("uses one official non-canceling bounded production queue", () => {
		expect(imageRelease.on).toHaveProperty("workflow_dispatch");
		expect(imageRelease.jobs.build?.if).toContain("github.event_name == 'workflow_dispatch'");
		expect(imageRelease.concurrency).toEqual({
			group: "clawdi-image-release-production",
			"cancel-in-progress": false,
			queue: "max",
		});
		expect(Object.keys(imageRelease.concurrency ?? {}).sort()).toEqual([
			"cancel-in-progress",
			"group",
			"queue",
		]);
		for (const job of Object.values(imageRelease.jobs)) {
			expect(job.concurrency).toBeUndefined();
		}
		expect(imageRelease.jobs["deploy-vps"]?.needs).toBe("build");
		expect(imageRelease.jobs["deploy-vps"]?.if).toBe(
			"needs.build.outputs.release_required == 'true'",
		);
		expect(imageRelease.on?.workflow_dispatch?.inputs?.ref?.description).toContain(
			"Do not use an older ref while an automatic release is running or pending.",
		);
		expect(releaseRunbook).toMatch(/up to 100 pending runs/);
		expect(releaseRunbook).toMatch(/time each\s+run starts waiting/);
		expect(releaseRunbook).toMatch(/workflow dispatch order is not guaranteed/);
		expect(releaseRunbook).toMatch(
			/Do not dispatch an older ref while an automatic release is running or\s+pending\./,
		);
		expect(releaseRunbook).not.toContain("FIFO");
	});

	test("pins the audited Kamal release and keeps the remote deploy lock fail-fast", () => {
		const sidecarKamalContract = backendCi.jobs.sidecar?.steps?.find(
			(step) => step.name === "Kamal 2.12 render contract",
		);
		expect(sidecarKamalContract?.run).toMatch(
			/docker build[^\n]*--load[^\n]*--tag "\$contract_image"[^\n]*--file - \./,
		);
		expect(sidecarKamalContract?.run).toContain("COPY config/deploy.yml config/deploy.yml");
		expect(sidecarKamalContract?.run).toContain(
			"FROM ruby:3.4.10-bookworm@sha256:8ff02c55f0467a3d03bc6c41b7500f9f0b30086a1861c601cd4e9dc5b8536a66",
		);
		expect(backendCiSource).not.toContain("ruby/setup-ruby");

		const kamalDeploy = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.name === "Kamal deploy",
		);
		expect(kamalDeploy?.run).toContain("gem install kamal -v '2.12.0' --no-document");
		expect(kamalDeploy?.run).toContain('test "$(kamal version)" = "2.12.0"');
		expect(kamalDeploy?.run).toContain("scripts/deploy-backend.sh");
		expect(kamalDeploy?.run).not.toContain("kamal deploy -P --version");
		expect(imageReleaseSource).not.toContain("~> 2.12");
		expect(imageReleaseSource).not.toContain("--lock-wait");
		expect(deployConfigSource).toMatch(/^minimum_version: 2\.12\.0$/m);
	});

	test("normalizes CI certificate references before Kamal reads secrets", () => {
		const writeSecrets = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(step) => step.name === "Write Kamal secrets",
		);
		expect(writeSecrets?.run).toContain('print "CLOUDFLARE_ORIGIN_CERT=$CLOUDFLARE_ORIGIN_CERT"');
		expect(writeSecrets?.run).toContain('print "CLOUDFLARE_ORIGIN_KEY=$CLOUDFLARE_ORIGIN_KEY"');
	});

	test("requires a valid metrics token and writes it without exposing it", () => {
		const step = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(candidate) => candidate.name === "Write Kamal secrets",
		);
		if (!step?.run) throw new Error("Missing Kamal secrets writer");
		expect(step.env?.METRICS_BEARER_TOKEN).toBe(`\${{ secrets.METRICS_BEARER_TOKEN }}`);
		const root = mkdtempSync(join(tmpdir(), "clawdi-metrics-secrets-"));
		try {
			const cases: [string, boolean][] = [
				["", false],
				["m".repeat(42), false],
				["m".repeat(43), true],
				["A_z-0".repeat(10), true],
				["m".repeat(128), true],
				["m".repeat(129), false],
				[`${"m".repeat(43)}=`, false],
				[`${"m".repeat(43)}+`, false],
				[`${"m".repeat(43)}\n`, false],
			];
			for (const [index, [token, valid]] of cases.entries()) {
				const dir = join(root, String(index));
				mkdirSync(dir);
				const result = spawnSync("bash", ["-eu", "-c", step.run], {
					cwd: dir,
					env: {
						PATH: process.env.PATH,
						TMPDIR: dir,
						KAMAL_SECRETS: "ADMIN_API_KEY=fake-render-value\nMETRICS_BEARER_TOKEN=stale",
						CHANNEL_WHATSAPP_BAILEYS_SIDECAR_TOKEN: "s".repeat(43),
						METRICS_BEARER_TOKEN: token,
						POSTHOG_API_KEY: "",
						WHATSAPP_TAILSCALE_EGRESS_ENABLED: "false",
					},
					encoding: "utf8",
				});
				expect(result.status).toBe(valid ? 0 : 1);
				expect(result.stdout).toBe("");
				expect(result.stderr).toBe("");
				if (valid) {
					const path = join(dir, ".kamal/secrets");
					const values = readFileSync(path, "utf8")
						.split("\n")
						.filter((line) => line.startsWith("METRICS_BEARER_TOKEN="));
					expect(values).toEqual([`METRICS_BEARER_TOKEN=${token}`]);
					expect(statSync(path).mode & 0o777).toBe(0o600);
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("writes an optional PostHog key exactly once without exposing it", () => {
		const step = imageRelease.jobs["deploy-vps"]?.steps?.find(
			(candidate) => candidate.name === "Write Kamal secrets",
		);
		if (!step?.run) throw new Error("Missing Kamal secrets writer");
		expect(step.env?.POSTHOG_API_KEY).toBe(`\${{ secrets.POSTHOG_API_KEY }}`);
		const root = mkdtempSync(join(tmpdir(), "clawdi-posthog-secrets-"));
		try {
			const cases: [string, boolean][] = [
				["", true],
				["phc_fixture-A_z0", true],
				["phc_", false],
				["personal_fixture", false],
				["phc_fixture\nINJECTED=value", false],
				["phc_fixture=", false],
				["phc_fixture secret", false],
				["phc_fixture$(command)", false],
			];
			for (const [index, [token, valid]] of cases.entries()) {
				const dir = join(root, String(index));
				mkdirSync(dir);
				const result = spawnSync("bash", ["-eu", "-c", step.run], {
					cwd: dir,
					env: {
						PATH: process.env.PATH,
						TMPDIR: dir,
						KAMAL_SECRETS: "ADMIN_API_KEY=fake-render-value\nPOSTHOG_API_KEY=stale",
						CHANNEL_WHATSAPP_BAILEYS_SIDECAR_TOKEN: "s".repeat(43),
						METRICS_BEARER_TOKEN: "m".repeat(43),
						POSTHOG_API_KEY: token,
						WHATSAPP_TAILSCALE_EGRESS_ENABLED: "false",
					},
					encoding: "utf8",
				});
				expect(result.status).toBe(valid ? 0 : 1);
				expect(result.stdout).toBe("");
				expect(result.stderr).toBe(valid ? "" : "POSTHOG_API_KEY has an invalid format\n");
				if (valid) {
					const path = join(dir, ".kamal/secrets");
					const values = readFileSync(path, "utf8")
						.split("\n")
						.filter((line) => line.startsWith("POSTHOG_API_KEY="));
					expect(values).toEqual([`POSTHOG_API_KEY=${token}`]);
					expect(statSync(path).mode & 0o777).toBe(0o600);
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("wires Docker health to API and channels-worker readiness", () => {
		expect(backendDockerfile).toContain("ca-certificates curl");
		const healthcheck = backendDockerfile.match(
			/HEALTHCHECK --interval=(\d+)s --timeout=(\d+)s --start-period=(\d+)s --retries=(\d+)/,
		);
		expect(healthcheck).not.toBeNull();
		if (!healthcheck) throw new Error("Backend Docker HEALTHCHECK is missing");
		const integer = (value: string | undefined, name: string): number => {
			if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid ${name}`);
			return Number(value);
		};
		const intervalSeconds = integer(healthcheck[1], "health interval");
		const timeoutSeconds = integer(healthcheck[2], "health timeout");
		const startPeriodSeconds = integer(healthcheck[3], "health start period");
		const retries = integer(healthcheck[4], "health retries");
		expect({ intervalSeconds, retries, startPeriodSeconds, timeoutSeconds }).toEqual({
			intervalSeconds: 5,
			retries: 8,
			startPeriodSeconds: 30,
			timeoutSeconds: 5,
		});
		expect(backendDockerfile).toContain(
			'CMD ["curl", "--fail", "--silent", "--show-error", "--max-time", "4", "http://127.0.0.1:8000/health"]',
		);
		expect(deployConfigSource).toMatch(/servers:\n[\s\S]*?channels-worker:\n[\s\S]*?proxy: false/);
		expect(deployConfigSource).toMatch(/healthcheck:\n\s+path: \/health/);
		const deployTimeout = deployConfigSource.match(/^deploy_timeout: (\d+)\b/m);
		expect(deployTimeout).not.toBeNull();
		if (!deployTimeout) throw new Error("Kamal deploy_timeout is missing");
		const deployTimeoutSeconds = integer(deployTimeout[1], "deploy timeout");
		const conservativeUnhealthySeconds =
			startPeriodSeconds +
			timeoutSeconds +
			intervalSeconds +
			retries * timeoutSeconds +
			(retries - 1) * intervalSeconds;
		expect(conservativeUnhealthySeconds).toBe(115);
		expect(conservativeUnhealthySeconds).toBeLessThan(deployTimeoutSeconds);
		expect(releaseRunbook).toMatch(/conservative 115-second unhealthy\s+deadline/);
		expect(backendMainSource).toContain('@app.get("/health"');
		expect(backendMainSource).toContain('await db.execute(text("SELECT 1"))');
		expect(channelWorkerSource).toContain("return self.ready and not self.stopping");
		expect(channelWorkerSource).toMatch(
			/workers = build_channel_workers\(\)\n\s+if health is not None:\n\s+health\.ready = True/,
		);
		expect(releaseRunbook).toMatch(
			/Every migration must therefore remain expand\/contract\s+compatible/,
		);
	});
});

function replaceOnce(source: string, current: string, replacement: string): string {
	const first = source.indexOf(current);
	if (first < 0 || source.indexOf(current, first + current.length) >= 0) {
		throw new Error(`expected one image release fixture occurrence of ${current}`);
	}
	return `${source.slice(0, first)}${replacement}${source.slice(first + current.length)}`;
}

test("Cloud workload deploy accepts disabled or complete configuration without leaking material", () => {
	const job = imageRelease.jobs["deploy-vps"];
	const command = job?.steps?.find(
		(step) => step.name === "Validate workload deployment configuration",
	)?.run;
	if (!command) throw new Error("Missing workload preflight");
	const source = "env://CLAWDI_CLOUD_WORKLOAD_SIGNING_PRIVATE_KEY";
	const refs = JSON.stringify({ [`sha256:${"a".repeat(64)}`]: source });
	for (const [mapping, key, status] of [
		["{}", "", 0],
		[refs, "synthetic-not-a-key", 0],
		[refs, "", 1],
		["{}", "synthetic-not-a-key", 1],
		["malformed", "synthetic-not-a-key", 1],
		[JSON.stringify(JSON.parse(refs), null, 2), "synthetic-not-a-key", 1],
		[JSON.stringify({ wrong: source }), "synthetic-not-a-key", 1],
		[refs.replace(source, "env://OTHER_ROLE"), "synthetic-not-a-key", 1],
	] as const) {
		const result = spawnSync("bash", ["-eu", "-c", command], {
			env: {
				PATH: process.env.PATH,
				PLATFORM_WORKLOAD_SIGNING_KEY_REFS: mapping,
				CLAWDI_CLOUD_WORKLOAD_SIGNING_PRIVATE_KEY: key,
			},
			encoding: "utf8",
		});
		expect(result.status).toBe(status);
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toContain("synthetic-not-a-key");
	}
	for (const name of [
		"PLATFORM_WORKLOAD_SIGNING_KEY_REFS",
		"CLAWDI_CLOUD_WORKLOAD_SIGNING_PRIVATE_KEY",
	]) {
		expect(job?.env?.[name]).toContain(`secrets.${name}`);
		expect(deployConfigSource).toContain(`    - ${name}`);
		expect(job?.steps?.find((step) => step.name === "Write Kamal secrets")?.run).toContain(
			`${name}=$${name}`,
		);
	}
});
