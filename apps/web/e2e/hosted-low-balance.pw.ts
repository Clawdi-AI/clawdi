import { expect, type Page, test } from "@playwright/test";
import {
	DEPLOY_API,
	openClawRuntimeEndpoint,
	railHostedCloudAgent,
	railHostedDeployment,
	railHostedEnvironmentId,
	stubHostedApi,
	stubOpenClawRuntime,
	walletState,
} from "./support/hosted-api-stub";

const LOW = "Your wallet balance is running low";
const EMPTY = "Your wallet is empty";
const banner = (page: Page, title: string) =>
	page.getByRole("alert").filter({ hasText: title, visible: true });

/** Serve a wallet balance that can change between polls; null fails the read. */
async function stubWalletBalance(page: Page, initial: string | null, state = walletState) {
	let balance = initial;
	let reads = 0;
	await page.route(`${DEPLOY_API}/v2/wallet`, async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		reads += 1;
		return route.fulfill({
			status: balance === null ? 400 : 200,
			headers: { "access-control-allow-origin": "*" },
			json: balance === null ? { detail: "unavailable" } : { ...state, balance_usd: balance },
		});
	});
	return {
		reads: () => reads,
		/** Change the balance and let the 30 s wallet poll observe it. */
		async set(next: string) {
			const before = reads;
			balance = next;
			await page.clock.fastForward(31_000);
			await expect.poll(() => reads).toBeGreaterThan(before);
		},
	};
}

test("low balance shows on an agent's Overview only below $2 and opens the wallet", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await page.clock.install();
	await stubHostedApi(page, {
		deployments: [railHostedDeployment],
		cloudAgents: [railHostedCloudAgent],
	});
	const wallet = await stubWalletBalance(page, "2.00");
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	// The first page load also waits for the cold dev server to compile this route.
	await expect(page.getByTestId("global-wallet-balance")).toContainText("$2.00", {
		timeout: 60_000,
	});
	await expect(banner(page, LOW)).toHaveCount(0);
	await wallet.set("1.99");
	await expect(banner(page, LOW)).toContainText("You have about $1.99 left.");
	await wallet.set("0");
	await expect(banner(page, EMPTY)).toContainText("Top up to continue using Clawdi AI.");
	await wallet.set("-0.655");
	await expect(banner(page, EMPTY)).toBeVisible();
	await banner(page, EMPTY).getByRole("button", { name: "Top up" }).click();
	await expect(page.getByTestId("settings-dialog")).toBeVisible();
	await expect(page).toHaveURL(/settings=billing-wallet/);
	await page.keyboard.press("Escape");
	await wallet.set("25.00");
	await expect(banner(page, EMPTY)).toHaveCount(0);
});

test("low balance stays hidden for own-model agents and when the wallet fails to load", async ({
	page,
}) => {
	const ownModel = {
		...railHostedDeployment,
		config_info: { ...railHostedDeployment.config_info, ai_provider_auth_kind: "api_key" as const },
	};
	await stubHostedApi(page, { deployments: [ownModel], cloudAgents: [railHostedCloudAgent] });
	const wallet = await stubWalletBalance(page, "0");
	await page.goto(`/agents/${railHostedEnvironmentId}`);
	await expect(page.getByTestId("global-wallet-balance")).toContainText("$0.00");
	await expect(page.locator('[data-overview-section="tools"]')).toBeVisible();
	await expect(banner(page, EMPTY)).toHaveCount(0);

	await page.unrouteAll({ behavior: "ignoreErrors" });
	await stubHostedApi(page, {
		deployments: [railHostedDeployment],
		cloudAgents: [railHostedCloudAgent],
	});
	const failed = await stubWalletBalance(page, null);
	await page.reload();
	await expect(page.locator('[data-overview-section="tools"]')).toBeVisible();
	await expect.poll(failed.reads).toBeGreaterThan(0);
	await expect(page.getByTestId("global-wallet-balance")).toBeEnabled();
	await expect(banner(page, EMPTY)).toHaveCount(0);
	await expect(banner(page, LOW)).toHaveCount(0);
	expect(wallet.reads()).toBeGreaterThan(0);
});

for (const { label, errorCode, action } of [
	{ label: "pending", errorCode: null, action: "Confirm payment" },
	{ label: "declined", errorCode: "card_declined", action: "Retry payment" },
]) {
	test(`a ${label} auto-reload opens its confirm control instead of a new top-up`, async ({
		page,
	}) => {
		await stubHostedApi(page, {
			deployments: [railHostedDeployment],
			cloudAgents: [railHostedCloudAgent],
		});
		await stubWalletBalance(page, "0", {
			...walletState,
			auto_reload_enabled: true,
			auto_reload_has_payment_method: true,
			auto_reload_status: errorCode ? "payment_failed" : "payment_action_required",
			auto_reload_action: {
				attempt_id: 1,
				payment_intent_id: "pi_fixture",
				client_secret: "pi_fixture_secret",
				error_code: errorCode,
			},
		});
		await page.goto(`/agents/${railHostedEnvironmentId}`);
		const alert = page
			.getByRole("alert")
			.filter({ hasText: errorCode ? "Auto-reload was declined" : "Your bank needs to confirm" });
		await expect(alert.getByRole("button", { name: "Top up" })).toHaveCount(0);
		await alert.getByRole("button", { name: action }).click();
		const section = page.getByTestId("settings-dialog").getByTestId("auto-reload-section");
		await expect(section.getByRole("button", { name: action })).toBeInViewport();
	});
}

for (const runtime of ["openclaw", "hermes"] as const) {
	test(`the ${runtime} chat frame keeps its document when the banner shows and clears`, async ({
		page,
		context,
	}) => {
		await page.clock.install();
		let documentLoads: () => number;
		let agentId: string = railHostedEnvironmentId;
		if (runtime === "openclaw") {
			const stub = await stubOpenClawRuntime(
				page,
				context,
				`${openClawRuntimeEndpoint}#bootstrapToken=one-time-token&bootstrapProfile=owner`,
			);
			agentId = stub.agentId;
			documentLoads = stub.documentLoads;
		} else {
			let loads = 0;
			documentLoads = () => loads;
			await stubHostedApi(page, {
				deployments: [
					{ ...railHostedDeployment, hermes_control_ui_url: "https://runtime.example/" },
				],
				cloudAgents: [railHostedCloudAgent],
			});
			await context.route("https://runtime.example/**", (route) => {
				if (route.request().isNavigationRequest()) loads += 1;
				return route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Chat</p>" });
			});
		}
		const wallet = await stubWalletBalance(page, "25.00");
		await page.goto(`/agents/${agentId}/console`);
		const title = runtime === "openclaw" ? "OpenClaw Control UI" : "Hermes Webapp";
		const iframe = page.locator(`iframe[title="${title}"]`);
		await expect(iframe).toBeVisible();
		await expect.poll(documentLoads).toBe(1);
		const body = page.frameLocator(`iframe[title="${title}"]`).locator("body");
		await body.evaluate(() => {
			document.title = "kept";
			document.body.append(document.createElement("textarea"));
		});
		const draft = page.frameLocator(`iframe[title="${title}"]`).locator("textarea");
		await draft.fill("unsent draft");
		const expectSameDocument = async () => {
			await expect(draft).toHaveValue("unsent draft");
			expect(await body.evaluate(() => document.title)).toBe("kept");
			expect(documentLoads()).toBe(1);
		};

		await wallet.set("1.50");
		await expect(banner(page, LOW)).toBeVisible();
		await expect(iframe).toBeFocused();
		await expect(draft).toBeFocused();
		await expectSameDocument();
		await wallet.set("0");
		await expect(banner(page, EMPTY)).toBeVisible();
		await expect(iframe).toBeFocused();
		await expectSameDocument();
		await banner(page, EMPTY).getByRole("button", { name: "Top up" }).click();
		await expect(page.getByTestId("settings-dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("settings-dialog")).toBeHidden();
		await wallet.set("25.00");
		await expect(banner(page, EMPTY)).toHaveCount(0);
		await expectSameDocument();
	});
}

for (const colorScheme of ["light", "dark"] as const) {
	for (const width of [390, 768, 1440]) {
		test(`low-balance layout at ${width}px in ${colorScheme}`, async ({
			page,
			context,
		}, testInfo) => {
			await page.emulateMedia({ colorScheme });
			await page.setViewportSize({ width, height: 844 });
			await stubHostedApi(page, {
				deployments: [
					{ ...railHostedDeployment, hermes_control_ui_url: "https://runtime.example/" },
				],
				cloudAgents: [railHostedCloudAgent],
			});
			await context.route("https://runtime.example/**", (route) =>
				route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Chat</p>" }),
			);
			await stubWalletBalance(page, "0");
			for (const section of ["", "/console"]) {
				await page.goto(`/agents/${railHostedEnvironmentId}${section}`);
				const alert = banner(page, EMPTY);
				await expect(alert).toBeVisible();
				const box = await alert.boundingBox();
				expect(box?.x).toBeGreaterThanOrEqual(0);
				expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
				expect(
					await page.evaluate(
						() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
					),
				).toBeLessThanOrEqual(0);
				if (section) {
					const frame = await page.locator('iframe[title="Hermes Webapp"]').boundingBox();
					expect(frame?.y ?? 0).toBeGreaterThanOrEqual((box?.y ?? 0) + (box?.height ?? 0));
					expect(frame?.height ?? 0).toBeGreaterThan(400);
					expect(box?.height ?? 0).toBeLessThan(width < 640 ? 140 : 90);
				}
				expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(
					colorScheme === "dark",
				);
				await testInfo.attach(`${section ? "console" : "overview"}-${width}-${colorScheme}`, {
					body: await page.screenshot(),
					contentType: "image/png",
				});
			}
		});
	}
}
