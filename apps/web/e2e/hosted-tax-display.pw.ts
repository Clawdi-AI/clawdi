import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import { fixtureAgentId, mutationDeploymentReadFixture } from "./hosted-stub-api";
import {
	_gotoHostedSettingsDialog,
	basicPlan,
	collectBrowserErrors,
	expectContainedInOwnerAndViewport,
	expectNoHorizontalOverflow,
	gotoHostedAgentSettings,
	includedBasicDeployment,
	paidBasicDeployment,
	performancePlan,
	planChangeQuoteResponse,
	stubCheckoutTotals,
	stubCompletedStripeCheckout,
	stubHostedApi,
	stubWalletStripeSetup,
	updateStripeCheckout,
	walletState,
} from "./support/hosted-api-stub";

const NOTE = "Prices exclude applicable tax.";

function totalsRow(owner: Locator, label: string) {
	return owner.getByText(label, { exact: true }).locator("xpath=..");
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: "image/png" });
}

async function openCardCheckout(page: Page, trialDays: number | null = null) {
	await stubHostedApi(page, {
		deployments: [includedBasicDeployment],
		plans: [basicPlan, performancePlan],
		checkoutResponses: [
			{
				status: 200,
				body: {
					flow_type: "checkout_session",
					funding_source: "stripe",
					action_url: null,
					checkout_url: "https://checkout.stripe.test/session",
					client_secret: "cs_test_tax",
					trial_period_days: trialDays,
				},
			},
		],
	});
	await page.goto("/deploy");
	await expect(page.getByText(NOTE, { exact: true })).toHaveCount(1);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const checkout = page.getByRole("dialog", { name: /Complete .* checkout/ });
	await expect(checkout.getByTestId("checkout-totals")).toBeVisible();
	return checkout;
}

for (const colorScheme of ["light", "dark"] as const) {
	for (const width of [375, 1440]) {
		test.describe(`${width}px ${colorScheme}`, () => {
			test.beforeEach(async ({ page }) => {
				await page.emulateMedia({ colorScheme });
				await page.setViewportSize({ width, height: 900 });
			});

			test("card checkout follows the live Stripe tax and total", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				const monthly = { dueNext: stubCheckoutTotals(1_000), trial: null };
				await stubCompletedStripeCheckout(page, {
					canConfirm: false,
					recurring: monthly,
					tax: { status: "requires_billing_address" },
					total: stubCheckoutTotals(1_000),
				});
				const checkout = await openCardCheckout(page);
				const totals = checkout.getByTestId("checkout-totals");
				const subscribe = checkout.getByRole("button", { name: "Subscribe", exact: true });
				const addressHint = checkout.getByText("Enter your billing address to calculate tax.");
				await expect(totalsRow(totals, "Total due today")).toContainText("$10.00");
				await expect(totals.getByText("Tax", { exact: true })).toHaveCount(0);
				await expect(addressHint).toBeVisible();
				await expect(subscribe).toBeDisabled();

				// An untaxed total stays unconfirmable until Stripe has calculated tax.
				await updateStripeCheckout(page, { canConfirm: true });
				await expect(subscribe).toBeDisabled();

				await updateStripeCheckout(page, {
					tax: { status: "ready" },
					total: stubCheckoutTotals(1_000, 88),
				});
				await expect(totalsRow(totals, "Subtotal")).toContainText("$10.00");
				await expect(totalsRow(totals, "Tax")).toContainText("$0.88");
				await expect(totalsRow(totals, "Total due today")).toContainText("$10.88");
				await expect(addressHint).toHaveCount(0);
				await expect(subscribe).toBeEnabled();
				await expect(checkout.getByText("Mock billing address form")).toHaveCount(0);
				await expectNoHorizontalOverflow(checkout, "checkout dialog");
				await subscribe.scrollIntoViewIfNeeded();
				await expectContainedInOwnerAndViewport(page, totals, checkout, "checkout totals");
				await capture(page, testInfo, `checkout-${width}-${colorScheme}`);

				// Stripe clears canConfirm while a changed address is recalculated.
				await updateStripeCheckout(page, { canConfirm: false });
				await expect(subscribe).toBeDisabled();
				await updateStripeCheckout(page, { canConfirm: true, total: stubCheckoutTotals(1_000) });
				await expect(totals.getByText("Tax", { exact: true })).toHaveCount(0);
				await expect(totalsRow(totals, "Total due today")).toContainText("$10.00");
				await expect(subscribe).toBeEnabled();
				expect(errors).toEqual([]);
			});

			test("wallet top-up follows the live Stripe tax and total", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				await stubCompletedStripeCheckout(page, {
					tax: { status: "requires_billing_address" },
					total: stubCheckoutTotals(2_500),
				});
				await stubHostedApi(page, {
					topUpResponses: [
						{
							status: 200,
							body: {
								status: "open",
								flow_type: "checkout_session",
								checkout_session_id: "cs_topup_tax",
								payment_intent_id: null,
								client_secret: "cs_topup_tax_secret_mock",
								amount_usd: "25.00",
							},
						},
					],
				});
				const settings = await _gotoHostedSettingsDialog(page, "billing-wallet");
				await settings.getByRole("button", { name: "Top up", exact: true }).click();
				const topUp = page.getByRole("dialog", { name: "Top up wallet", exact: true });
				await topUp.getByRole("button", { name: "Continue with $25.00" }).click();
				const totals = topUp.getByTestId("checkout-totals");
				await expect(topUp).toContainText("add $25.00 to your wallet");
				await expect(totalsRow(totals, "Total due today")).toContainText("$25.00");
				await expect(topUp.getByRole("button", { name: "Pay $25.00", exact: true })).toBeDisabled();

				await updateStripeCheckout(page, {
					tax: { status: "ready" },
					total: stubCheckoutTotals(2_500, 219),
				});
				await expect(totalsRow(totals, "Subtotal")).toContainText("$25.00");
				await expect(totalsRow(totals, "Tax")).toContainText("$2.19");
				await expect(totalsRow(totals, "Total due today")).toContainText("$27.19");
				const pay = topUp.getByRole("button", { name: "Pay $27.19", exact: true });
				await expect(pay).toBeEnabled();
				await expectNoHorizontalOverflow(topUp, "top-up dialog");
				await pay.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `top-up-${width}-${colorScheme}`);
				expect(errors).toEqual([]);
			});

			test("auto-reload authorization covers applicable tax", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				const walletSetupCreates: Array<{ body: string; idempotencyKey: string | null }> = [];
				await stubWalletStripeSetup(page);
				await stubHostedApi(page, {
					walletSetupCreates,
					walletState: {
						...walletState,
						auto_reload_adds_tax: true,
					},
				});
				const settings = await _gotoHostedSettingsDialog(page, "billing-wallet");
				const autoReload = settings.getByTestId("auto-reload-section");
				await autoReload.getByRole("switch", { name: "Auto-reload" }).click();
				await expect(autoReload).toContainText("plus applicable tax.");
				await autoReload.getByRole("button", { name: "Review and authorize" }).click();
				const setup = page.getByRole("dialog", { name: "Authorize a card for auto-reload" });
				await expect(setup).toContainText("Clawdi charges this total plus applicable tax.");
				await expect(setup).toContainText("after the amount added, before tax, reaches $100.00.");
				await expect.poll(() => walletSetupCreates.length).toBe(1);
				expect(JSON.parse(walletSetupCreates[0]?.body ?? "{}").consent_version).toBe(
					"wallet_auto_reload_off_session_v3",
				);
				await expectNoHorizontalOverflow(setup, "auto-reload dialog");
				await capture(page, testInfo, `auto-reload-${width}-${colorScheme}`);
				expect(errors).toEqual([]);
			});

			test("a reload confirmation shows the exact charge", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				await stubWalletStripeSetup(page);
				const action = {
					attempt_id: 1,
					payment_intent_id: "pi_fixture",
					client_secret: "pi_fixture_secret_mock",
					error_code: null,
				};
				// The settings changed after the attempt was created.
				const pending = {
					...walletState,
					auto_reload_amount_cents: 5_000,
					auto_reload_status: "payment_action_required" as const,
				};
				await stubHostedApi(page, {
					walletState: {
						...pending,
						auto_reload_action: { ...action, amount_cents: 2_500, tax_cents: 219 },
					},
				});
				let settings = await _gotoHostedSettingsDialog(page, "billing-wallet");
				let reload = settings.getByTestId("auto-reload-section");
				await reload.getByRole("button", { name: "Confirm payment", exact: true }).click();
				const totals = reload.getByTestId("checkout-totals");
				await expect(totalsRow(totals, "Amount")).toContainText("$25.00");
				await expect(totalsRow(totals, "Tax")).toContainText("$2.19");
				await expect(totalsRow(totals, "Total")).toContainText("$27.19");
				const confirm = reload.getByRole("button", { name: "Confirm $27.19 payment" });
				await expect(confirm).toBeVisible();
				await expectNoHorizontalOverflow(settings, "reload confirmation");
				await confirm.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `reload-confirm-${width}-${colorScheme}`);

				// An older API sends no amounts for the attempt.
				await page.unrouteAll({ behavior: "ignoreErrors" });
				await stubHostedApi(page, { walletState: { ...pending, auto_reload_action: action } });
				settings = await _gotoHostedSettingsDialog(page, "billing-wallet");
				reload = settings.getByTestId("auto-reload-section");
				await reload.getByRole("button", { name: "Confirm payment", exact: true }).click();
				await expect(reload.getByText("Auto-reload charge: $50.00")).toBeVisible();
				await expect(reload.getByTestId("checkout-totals")).toHaveCount(0);
				expect(errors).toEqual([]);
			});

			test("wallet quotes split price and tax", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				const checkoutRequests: string[] = [];
				const quote = {
					plan_slug: "compute_basic",
					billing_term_months: 1,
					funding_source: "wallet",
					currency: "usd",
					term_price_cents: 2_175,
					subtotal_cents: 2_000,
					tax_cents: 175,
					preview_invoice_id: "upcoming_taxed",
					expires_at: "2036-07-16T00:15:00Z",
					debit_amount_usd: "21.75",
					balance_before_usd: "100.00",
					balance_after_usd: "78.25",
				};
				const paid = paidBasicDeployment.compute_subscription;
				if (!paid) throw new Error("Missing subscription fixture");
				const deployment = mutationDeploymentReadFixture({
					...paidBasicDeployment,
					status: "stopped",
					compute_subscription: {
						...paid,
						status: "canceled",
						recovery_action: "start_new",
						actions: null,
					},
				});
				await stubHostedApi(page, {
					deployments: [{ ...deployment, start_action: "subscribe" as const }],
					plans: [basicPlan, performancePlan],
					walletState: { ...walletState, balance_usd: "100.00" },
					checkoutRequests,
					subscriptionQuoteResponses: Array(4).fill(quote),
				});
				await page.goto(`/agents/${deployment.agent_id}/settings`);
				await page.waitForLoadState("networkidle");
				await page.getByRole("button", { name: "Subscribe to start", exact: true }).click();
				const dialog = page.getByRole("dialog", { name: "Choose a paid subscription" });
				await expect(dialog.getByText(NOTE, { exact: true })).toHaveCount(1);
				await expect(dialog.getByTestId("quote-tax-rows")).toHaveCount(0);
				await dialog.getByRole("button", { name: "Wallet", exact: true }).click();
				const rows = dialog.getByTestId("quote-tax-rows");
				await expect(totalsRow(rows, "Subtotal")).toContainText("$20.00");
				await expect(totalsRow(rows, "Tax")).toContainText("$1.75");
				await expect(dialog.getByTestId("wallet-debit-equation")).toContainText("$21.75");
				await expectNoHorizontalOverflow(dialog, "subscription dialog");
				await rows.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `wallet-quote-${width}-${colorScheme}`);
				await dialog.getByRole("button", { name: "Pay $21.75 from wallet" }).click();
				await expect.poll(() => checkoutRequests.length).toBe(1);
				expect(JSON.parse(checkoutRequests[0] ?? "{}").quote).toEqual(quote);
				expect(errors).toEqual([]);
			});

			test("plan change quotes split price and tax", async ({ page }, testInfo) => {
				const errors = collectBrowserErrors(page);
				const upgrade = planChangeQuoteResponse({
					operationId: "op_taxed_upgrade",
					subscriptionId: 42,
					fundingSource: "stripe",
					currentPlanSlug: "compute_basic",
					targetPlanSlug: "compute_performance",
					currentBillingTermMonths: 12,
					targetBillingTermMonths: 12,
					changeKind: "immediate_upgrade",
					effectiveAt: "2026-07-16T00:00:00Z",
					amountCents: 10_179,
					amountUsd: null,
				});
				await stubHostedApi(page, {
					deployments: [paidBasicDeployment],
					plans: [basicPlan, performancePlan],
					planQuoteResponses: [{ ...upgrade, subtotal_cents: 9_360, tax_cents: 819 }],
				});
				await gotoHostedAgentSettings(page, fixtureAgentId(paidBasicDeployment), "Basic");
				await page
					.locator('[data-slot="compute-subscription-card"]')
					.getByRole("button", { name: "Manage", exact: true })
					.click();
				const dialog = page.getByRole("dialog");
				await dialog.getByRole("combobox", { name: "Compute plan" }).click();
				await page.getByRole("option", { name: "Performance", exact: true }).click();
				await expect(dialog.getByText(NOTE)).toHaveCount(1);
				await dialog.getByRole("button", { name: "Review change" }).click();
				const rows = dialog.getByTestId("quote-tax-rows");
				await expect(totalsRow(rows, "Subtotal")).toContainText("$93.60");
				await expect(totalsRow(rows, "Tax")).toContainText("$8.19");
				await expect(dialog.getByText("$101.79", { exact: true })).toBeVisible();
				await expectNoHorizontalOverflow(dialog, "plan change dialog");
				await capture(page, testInfo, `plan-change-${width}-${colorScheme}`);
				expect(errors).toEqual([]);
			});
		});
	}
}

test("deploy wizard shows the tax a wallet quote includes", async ({ page }, testInfo) => {
	const quote = (taxCents: number | null) => ({
		plan_slug: "compute_basic",
		billing_term_months: 1,
		funding_source: "wallet",
		currency: "usd",
		term_price_cents: 2_000 + (taxCents ?? 0),
		// Hosted omits both fields when tax is not calculated.
		...(taxCents === null ? {} : { subtotal_cents: 2_000, tax_cents: taxCents }),
		expires_at: "2036-07-16T00:15:00Z",
		debit_amount_usd: ((2_000 + (taxCents ?? 0)) / 100).toFixed(2),
		balance_before_usd: "100.00",
		balance_after_usd: ((8_000 - (taxCents ?? 0)) / 100).toFixed(2),
	});
	for (const [taxCents, amount] of [
		[175, "Debit today: $21.75"],
		[0, "Debit today: $20.00"],
		[null, "Debit today: $20.00"],
	] as const) {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await stubHostedApi(page, {
			deployments: [includedBasicDeployment],
			plans: [basicPlan, performancePlan],
			walletState: { ...walletState, balance_usd: "100.00" },
			subscriptionQuoteResponses: Array(4).fill(quote(taxCents)),
		});
		await page.goto("/deploy");
		await page
			.locator("form")
			.getByRole("button", { name: /Wallet balance/ })
			.click();
		const deployAmount = page.getByTestId("deploy-amount");
		await expect(deployAmount).toContainText(amount);
		await expect(deployAmount.getByText("Includes $1.75 tax", { exact: true })).toHaveCount(
			taxCents ? 1 : 0,
		);
		await expect(deployAmount.getByText(/Includes/)).toHaveCount(taxCents ? 1 : 0);
		if (taxCents) await capture(page, testInfo, "deploy-wizard-wallet");
	}
});

test("card trial shows $0 today and the taxed charge after it", async ({ page }, testInfo) => {
	await stubCompletedStripeCheckout(page, {
		recurring: { dueNext: stubCheckoutTotals(1_000, 88), trial: { trialPeriodDays: 7 } },
		total: stubCheckoutTotals(0),
	});
	const checkout = await openCardCheckout(page, 7);
	const totals = checkout.getByTestId("checkout-totals");
	await expect(totalsRow(totals, "Total due today")).toContainText("$0.00");
	await expect(totalsRow(totals, "Tax")).toContainText("$0.88");
	await expect(totalsRow(totals, "Due after trial")).toContainText("$10.88");
	await expect(checkout.getByText("Mock secure payment form")).toBeVisible();
	await capture(page, testInfo, "checkout-trial");
});
