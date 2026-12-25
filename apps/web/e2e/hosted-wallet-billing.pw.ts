import { expect, test } from "@playwright/test";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired, SettleResponse } from "@x402/core/types";
import { isHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type {
	WalletBinding,
	WalletState,
	WalletTransaction,
} from "../src/hosted/billing/contracts";
import {
	basicPlan,
	collectBrowserErrors,
	fixtureAgentId,
	gotoHostedSettingsDialog,
	performancePlan,
	stubHostedApi,
	walletActiveDeployment,
	walletPastDueDeployment,
	walletState,
} from "./hosted-stub-api";
import { expectNoHorizontalOverflow } from "./support/hosted-api-stub";

const DEPLOY_API = process.env.E2E_HOSTED_DEPLOY_API_URL ?? "http://127.0.0.1:8001";

// Shapes as hosted lists them: `kind` is the ledger operation and store refunds debit the Wallet.
const walletTransactions: WalletTransaction[] = [
	{
		id: "wallet:store-refund",
		kind: "store_refund",
		occurred_at: "2026-10-06T18:00:00Z",
		amount: "10.00",
		currency: "usd",
		direction: "debit",
		status: "applied",
		funding: "wallet",
	},
	{
		id: "wallet:store-topup",
		kind: "store_topup",
		occurred_at: "2026-10-05T18:00:00Z",
		amount: "25.00",
		currency: "usd",
		direction: "credit",
		status: "applied",
		funding: "store",
	},
	{
		id: "wallet:card-topup",
		kind: "topup",
		occurred_at: "2026-10-04T18:00:00Z",
		amount: "50.00",
		currency: "usd",
		direction: "credit",
		status: "applied",
		funding: "card",
		receipt_url: "https://pay.stripe.com/receipts/e2e",
	},
];

test("wallet top-up completion refreshes an automatically paid open invoice", async ({ page }) => {
	const errors = collectBrowserErrors(page);
	const deployments: unknown[] = [walletPastDueDeployment];
	const topUpRequests: string[] = [];
	await stubHostedApi(page, {
		deployments,
		plans: [basicPlan, performancePlan],
		topUpRequests,
		onTopUpSuccess: () => deployments.splice(0, 1, walletActiveDeployment),
	});
	await page.goto(`/agents/${fixtureAgentId(walletPastDueDeployment)}`);

	const pastDueAlert = page.getByRole("alert").filter({ hasText: "Wallet payment past due" });
	await expect(pastDueAlert).toBeVisible();
	await expect(pastDueAlert).toContainText(
		"Stripe will keep the invoice open while funds are short",
	);
	// The Compute card owns the recovery action, so the banner drops its own.
	await expect(pastDueAlert.getByRole("button")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Fix payment" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /Retry payment/ })).toHaveCount(0);

	const computeCard = page
		.getByRole("article")
		.filter({ has: page.getByRole("link", { name: "Compute", exact: true }) });
	// Let hydration settle before the settings dialog's focus isolation mutates the page.
	await page.waitForLoadState("networkidle");
	await computeCard.getByRole("button", { name: "Top up" }).click();
	const settingsDialog = page.getByTestId("settings-dialog");
	await expect(settingsDialog).toBeVisible();
	await settingsDialog.getByRole("button", { name: "Top up", exact: true }).click();
	const topUpDialog = page.getByRole("dialog").filter({ hasText: "Top up wallet" });
	await expect(topUpDialog).toBeVisible();
	await topUpDialog.getByRole("button", { name: "Continue with $25.00" }).click();

	await expect.poll(() => topUpRequests.length).toBe(1);
	await expect(page.getByText("Payment accepted", { exact: true })).toBeVisible();
	await expect(pastDueAlert).toHaveCount(0);
	await expect(settingsDialog.getByRole("heading", { name: "Wallet", level: 2 })).toBeVisible();
	expect(JSON.parse(topUpRequests[0] ?? "{}")).toEqual({
		amount_cents: 2_500,
	});
	expect(errors, `wallet open-invoice top-up: ${errors.join(" | ")}`).toEqual([]);
});

test("wallet transactions label in-app purchases and refunds at desktop and phone widths", async ({
	page,
}) => {
	const errors = collectBrowserErrors(page);
	await stubHostedApi(page, { walletTransactions });
	for (const viewport of [
		{ name: "desktop", width: 1280, height: 900 },
		{ name: "phone", width: 390, height: 844 },
	]) {
		await page.setViewportSize(viewport);
		const dialog = await gotoHostedSettingsDialog(page, "billing-wallet");
		const section = dialog.locator("section#transactions");
		const rows =
			viewport.name === "desktop" ? section.getByRole("row") : section.getByRole("listitem");
		const row = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });

		await expect(row("In-app purchase")).toContainText("App store");
		await expect(row("In-app purchase")).toContainText("+$25.00");
		await expect(row("In-app purchase refund")).toContainText("Wallet");
		await expect(row("In-app purchase refund")).toContainText("−$10.00");
		await expect(row("Top-up").getByRole("button", { name: "Receipt" })).toBeVisible();
		await expect(section.getByText("Other transaction")).toHaveCount(0);
		// Only the desktop receipt column uses a dash for a missing document.
		await expect(rows.getByText("—", { exact: true })).toHaveCount(
			viewport.name === "desktop" ? 2 : 0,
		);
		await expectNoHorizontalOverflow(section, `${viewport.name} wallet transactions`);
	}
	expect(errors, `wallet transactions: ${errors.join(" | ")}`).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
	for (const width of [375, 1440]) {
		test(`usage tax names its month and is explained at top-up (${width}px ${colorScheme})`, async ({
			page,
		}, testInfo) => {
			await page.emulateMedia({ colorScheme });
			await page.setViewportSize({ width, height: 900 });
			const errors = collectBrowserErrors(page);
			await stubHostedApi(page, {
				walletTransactions: [
					{
						id: "wallet:usage-tax",
						kind: "usage_tax",
						occurred_at: "2027-02-02T06:00:00Z",
						amount: "0.66",
						currency: "usd",
						direction: "debit",
						status: "applied",
						funding: "wallet",
						context: {
							period_start: "2027-01-01T00:00:00Z",
							period_end: "2027-02-01T00:00:00Z",
						},
					},
				],
			});
			const settings = await gotoHostedSettingsDialog(page, "billing-wallet");
			const transactions = settings.locator("section#transactions");
			const row = transactions
				.getByRole(width === 1440 ? "row" : "listitem")
				.filter({ hasText: "Sales tax on AI usage" });
			await expect(row).toContainText("January 2027");
			await expect(row).toContainText("−$0.66");
			await expectNoHorizontalOverflow(transactions, "wallet transactions");
			await row.scrollIntoViewIfNeeded();
			await testInfo.attach("wallet-usage-tax", {
				body: await page.screenshot(),
				contentType: "image/png",
			});

			await settings.getByRole("button", { name: "Top up", exact: true }).click();
			const topUp = page.getByRole("dialog", { name: "Top up wallet" });
			await expect(topUp).toContainText(
				"AI usage prices exclude applicable tax, which is taken from your wallet monthly.",
			);
			await expectNoHorizontalOverflow(topUp, "top-up dialog");
			await testInfo.attach("top-up", {
				body: await page.screenshot(),
				contentType: "image/png",
			});
			expect(errors).toEqual([]);
		});
	}
}

test("x402 stays gated, then binds and recovers an unverifiable browser-wallet payment", async ({
	page,
}) => {
	const errors = collectBrowserErrors(page);
	const payer = privateKeyToAccount(`0x${"1".repeat(64)}`);
	const payTo = `0x${"2".repeat(40)}`;
	const transaction = `0x${"3".repeat(64)}`;
	const attemptId = "22222222-2222-4222-8222-222222222222";
	const attemptExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
	const endpoint = `${DEPLOY_API}/v2/x402/topup?attempt_id=${attemptId}`;
	const challenge = {
		challenge_id: "11111111-1111-4111-8111-111111111111",
		message: "api.example.test wants you to verify this Wallet address.",
		expires_at: new Date(Date.now() + 60_000).toISOString(),
	};
	const currentWallet: WalletState = {
		...walletState,
		x402_enabled: false,
		x402_payment_authority: null,
		x402_payment_status: "idle" as const,
		x402_payment_attempt: null,
	};
	let binding: WalletBinding = { bound: false, address: null, verified_at: null };
	const bindingAuthorizations: Array<string | null> = [];
	const attemptAuthorizations: Array<string | null> = [];
	const bindingVerifyBodies: unknown[] = [];
	const personalSignMessages: string[] = [];
	const typedDataPayloads: string[] = [];
	const publicPaymentHeaders: Array<Record<string, string>> = [];

	await page.exposeFunction("__x402PersonalSign", async (message: string) => {
		personalSignMessages.push(message);
		if (!isHex(message)) throw new Error("invalid personal-sign payload");
		return payer.signMessage({ message: { raw: message } });
	});
	await page.exposeFunction("__x402TypedSign", async (serialized: string) => {
		typedDataPayloads.push(serialized);
		return payer.signTypedData(JSON.parse(serialized));
	});
	await page.addInitScript(
		({ address }) => {
			Reflect.set(window, "ethereum", {
				async request({ method, params }: { method: string; params?: readonly unknown[] }) {
					if (method === "eth_requestAccounts") return [address];
					const payload = method === "eth_signTypedData_v4" ? params?.[1] : params?.[0];
					if (typeof payload !== "string") throw new Error("missing signing payload");
					const functionName =
						method === "personal_sign"
							? "__x402PersonalSign"
							: method === "eth_signTypedData_v4"
								? "__x402TypedSign"
								: null;
					if (!functionName) throw new Error("unsupported wallet method");
					const signer = Reflect.get(window, functionName);
					if (typeof signer !== "function") throw new Error("missing test signer");
					return Reflect.apply(signer, window, [payload]);
				},
			});
		},
		{ address: payer.address },
	);

	await stubHostedApi(page, { walletState: currentWallet });
	await page.route(`${DEPLOY_API}/v2/wallet-binding/challenge`, async (route) => {
		bindingAuthorizations.push(route.request().headers().authorization ?? null);
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(challenge),
		});
	});
	await page.route(`${DEPLOY_API}/v2/wallet-binding`, async (route) => {
		bindingAuthorizations.push(route.request().headers().authorization ?? null);
		if (route.request().method() === "GET") {
			return route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(binding),
			});
		}
		if (route.request().method() === "POST") {
			const body: unknown = route.request().postDataJSON();
			bindingVerifyBodies.push(body);
			binding = {
				bound: true,
				address: payer.address,
				verified_at: "2026-08-16T12:00:00Z",
			};
			return route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(binding),
			});
		}
		return route.fulfill({ status: 204 });
	});
	await page.route(`${DEPLOY_API}/v2/x402/attempts`, async (route) => {
		attemptAuthorizations.push(route.request().headers().authorization ?? null);
		currentWallet.x402_payment_status = "processing";
		currentWallet.x402_payment_attempt = {
			attempt_id: attemptId,
			status: "awaiting_payment",
			expires_at: attemptExpiresAt,
		};
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ attempt_id: attemptId, expires_at: attemptExpiresAt }),
		});
	});
	await page.route(endpoint, async (route) => {
		const headers = route.request().headers();
		publicPaymentHeaders.push(headers);
		const required: PaymentRequired = {
			x402Version: 2,
			resource: { url: endpoint },
			accepts: [
				{
					scheme: "exact",
					network: "eip155:8453",
					amount: "5000000",
					asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
					payTo,
					maxTimeoutSeconds: 300,
					extra: { name: "USD Coin", version: "2" },
				},
			],
		};
		if (!headers["payment-signature"]) {
			return route.fulfill({
				status: 402,
				contentType: "application/json",
				headers: {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Expose-Headers": "PAYMENT-REQUIRED",
					"PAYMENT-REQUIRED": encodePaymentRequiredHeader(required),
				},
				body: JSON.stringify(required),
			});
		}
		currentWallet.x402_payment_status = "processing";
		currentWallet.x402_payment_attempt = {
			attempt_id: attemptId,
			status: "processing",
			expires_at: attemptExpiresAt,
		};
		const malformedSettlement: SettleResponse = {
			success: true,
			transaction: "0x1234",
			network: "eip155:8453",
			payer: payer.address,
			amount: "5000000",
		};
		return route.fulfill({
			status: 200,
			contentType: "application/json",
			headers: {
				"Access-Control-Allow-Origin": "*",
				"Access-Control-Expose-Headers": "PAYMENT-RESPONSE",
				"PAYMENT-RESPONSE": encodePaymentResponseHeader(malformedSettlement),
			},
			body: JSON.stringify({ status: "succeeded", transaction }),
		});
	});

	let settings = await gotoHostedSettingsDialog(page, "billing-wallet");
	await expect(settings.getByText("Coming soon", { exact: true })).toBeVisible();

	Object.assign(currentWallet, {
		x402_enabled: true,
		x402_payment_authority: {
			api_origin: DEPLOY_API,
			pay_to: payTo,
			amount_atomic: "5000000",
		},
		x402_payment_status: "idle" as const,
		x402_payment_attempt: null,
	});
	settings = await gotoHostedSettingsDialog(page, "billing-wallet");
	await expect(settings.getByText("No wallet verified", { exact: true })).toBeVisible();
	await settings.getByRole("button", { name: "Connect & verify" }).click();
	await expect(settings.getByText(payer.address, { exact: true }).first()).toBeVisible();
	await expect(settings.getByRole("button", { name: /Review \$5\.00 top-up/ })).toBeEnabled();

	await settings.getByRole("button", { name: /Review \$5\.00 top-up/ }).click();
	const confirmation = page.getByRole("dialog", { name: "Confirm Base USDC top-up" });
	await expect(confirmation).toContainText("$5.00 USDC");
	await expect(confirmation).toContainText(payer.address);
	await confirmation.getByRole("button", { name: "Pay $5.00 USDC" }).click();

	await expect.poll(() => typedDataPayloads.length).toBe(1);
	await expect.poll(() => publicPaymentHeaders.length).toBe(2);
	await expect(settings.getByText("USDC payment in progress", { exact: true })).toBeVisible();
	await expect(
		settings.getByText("Wait for this payment to complete before starting another."),
	).toBeVisible();
	await expect(settings.getByRole("button", { name: /\$5\.00 top-up/ })).toBeDisabled();

	await page.reload();
	settings = await gotoHostedSettingsDialog(page, "billing-wallet");
	await expect(settings.getByText("USDC payment in progress", { exact: true })).toBeVisible();
	await expect(settings.getByRole("button", { name: /\$5\.00 top-up/ })).toBeDisabled();
	expect(attemptAuthorizations).toEqual(["Bearer dev-bypass"]);
	expect(publicPaymentHeaders).toHaveLength(2);

	currentWallet.x402_payment_status = "idle";
	currentWallet.x402_payment_attempt = {
		attempt_id: attemptId,
		status: "completed",
		expires_at: attemptExpiresAt,
	};
	await expect(settings.getByRole("button", { name: /\$5\.00 top-up/ })).toBeEnabled({
		timeout: 10_000,
	});

	expect(personalSignMessages).toEqual([toHex(challenge.message)]);
	expect(bindingVerifyBodies).toEqual([
		{
			challenge_id: challenge.challenge_id,
			signature: expect.stringMatching(/^0x[0-9a-fA-F]{130}$/),
		},
	]);
	expect(
		bindingAuthorizations.every((authorization) => authorization === "Bearer dev-bypass"),
	).toBe(true);
	expect(publicPaymentHeaders.map((headers) => headers.authorization ?? null)).toEqual([
		null,
		null,
	]);
	expect(publicPaymentHeaders.map((headers) => headers.cookie ?? null)).toEqual([null, null]);
	expect(publicPaymentHeaders[0]?.["payment-signature"]).toBeUndefined();
	expect(publicPaymentHeaders[1]?.["payment-signature"]).toBeTruthy();
	const unexpectedErrors = errors.filter(
		(message) => !message.includes("server responded with a status of 402 (Payment Required)"),
	);
	expect(unexpectedErrors, `x402 browser flow: ${errors.join(" | ")}`).toEqual([]);
});
