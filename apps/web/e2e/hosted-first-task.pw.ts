import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
	hostedOverviewSessionsPage,
	railHostedCloudAgent,
	railHostedDeployment,
	railHostedEnvironmentId,
	stubHostedApi,
} from "./support/hosted-api-stub";

const TASK =
	"Turn these notes into a checklist: choose a date, invite the team, and prepare an agenda.";
// The loading skeleton can still be mounted while the real card appears.
const card = (page: Page) =>
	page.locator('[data-overview-module="dashboard"]:not([data-overview-module-skeleton])');
const chatLink = (page: Page) => page.getByRole("link", { name: "Chat on the web", exact: true });

async function stubAgent(
	page: Page,
	context: BrowserContext,
	options: Pick<Parameters<typeof stubHostedApi>[1] & object, "sessionsPage" | "sessionsResponse">,
) {
	await stubHostedApi(page, {
		deployments: [{ ...railHostedDeployment, hermes_control_ui_url: "https://runtime.example/" }],
		cloudAgents: [railHostedCloudAgent],
		...options,
	});
	await context.route("https://runtime.example/**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Chat</p>" }),
	);
}

test("a new agent offers one task to copy and then opens the chat", async ({ page, context }) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await stubAgent(page, context, {});
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	await expect(card(page)).toContainText(TASK);
	await card(page).getByRole("button", { name: "Copy first task" }).click();
	await expect(card(page).getByText("Copied", { exact: true })).toBeAttached();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(TASK);
	await expect(page).toHaveURL(`/agents/${railHostedEnvironmentId}`);
	await chatLink(page).click();
	await expect(page).toHaveURL(`/agents/${railHostedEnvironmentId}/console`);
});

test("the task goes away on its own once the first session syncs", async ({ page, context }) => {
	await page.clock.install();
	const sessionsPage = hostedOverviewSessionsPage(0);
	await stubAgent(page, context, { sessionsPage });
	let requests = 0;
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/v1/sessions" && request.method() === "GET")
			requests += 1;
	});
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	await expect(card(page)).toContainText(TASK);
	const initial = requests;
	await page.clock.fastForward(31_000);
	await expect.poll(() => requests).toBe(initial + 1);
	await expect(card(page)).toContainText(TASK);
	Object.assign(sessionsPage, hostedOverviewSessionsPage(1));
	await page.clock.fastForward(31_000);
	await expect(
		page.getByRole("region", { name: "Recent sessions" }).locator("article"),
	).toHaveCount(1);
	await expect(card(page)).not.toContainText(TASK);
	const settled = requests;
	await page.clock.fastForward(31_000);
	await page.clock.fastForward(31_000);
	expect(requests).toBe(settled);
});

test("the task stays hidden while sessions load and once one exists", async ({ page, context }) => {
	await stubAgent(page, context, {
		sessionsResponse: { status: 200, delayMs: 3_000, body: hostedOverviewSessionsPage(1) },
	});
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	await expect(chatLink(page)).toBeVisible();
	await expect(card(page)).not.toContainText(TASK);
	await expect(
		page.getByRole("region", { name: "Recent sessions" }).locator("article"),
	).toHaveCount(1);
	await expect(card(page)).not.toContainText(TASK);
});

test("the task stays hidden when the session list fails to load", async ({ page, context }) => {
	await stubAgent(page, context, {
		sessionsResponse: { status: 400, body: { detail: "unavailable" } },
	});
	const failed = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/v1/sessions" && response.status() === 400,
	);
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	await failed;
	await expect(chatLink(page)).toBeVisible();
	await expect(
		page
			.getByRole("region", { name: "Recent sessions" })
			.getByText("No sessions from this agent yet."),
	).toHaveCount(0);
	await expect(card(page)).not.toContainText(TASK);
});

for (const colorScheme of ["light", "dark"] as const) {
	for (const width of [390, 768, 1440]) {
		test(`first-task layout at ${width}px in ${colorScheme}`, async ({
			page,
			context,
		}, testInfo) => {
			await page.emulateMedia({ colorScheme });
			await page.setViewportSize({ width, height: 844 });
			await stubAgent(page, context, {});
			await page.goto(`/agents/${railHostedEnvironmentId}`);
			const copy = card(page).getByRole("button", { name: "Copy first task" });
			await expect(copy).toBeVisible();
			const outer = await card(page).boundingBox();
			const inner = await copy.boundingBox();
			if (!outer || !inner) throw new Error("Card and copy button must be laid out");
			expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
			expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
				),
			).toBeLessThanOrEqual(0);
			if (width === 390) {
				// Stacked neighbours keep their own height.
				const channels = await page.locator('[data-overview-module="channels"]').boundingBox();
				expect(channels?.height ?? 0).toBeLessThan(outer.height);
			}
			await testInfo.attach(`overview-${width}-${colorScheme}`, {
				body: await page.screenshot(),
				contentType: "image/png",
			});
		});
	}
}
