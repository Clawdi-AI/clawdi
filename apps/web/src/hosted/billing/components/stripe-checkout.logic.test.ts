import { describe, expect, test } from "bun:test";
import type { StripeCheckoutStatus } from "@stripe/stripe-js";
import type { CheckoutOperationResult } from "@/hosted/billing/billing-client";
import {
	checkoutRedirectUrl,
	checkoutTotalsRows,
	checkoutUiModeForPublishableKey,
	completedCheckoutPaymentStatus,
} from "@/hosted/billing/components/stripe-checkout.logic";

describe("stripe checkout logic", () => {
	const amount = (cents: number) => ({
		amount: `$${(cents / 100).toFixed(2)}`,
		minorUnitsAmount: cents,
	});
	const zero = amount(0);
	const totals = (subtotalCents: number, taxCents: number) => ({
		appliedBalance: zero,
		balanceAppliedToNextInvoice: false,
		billingCycleAnchor: null,
		discount: zero,
		shippingRate: zero,
		subtotal: amount(subtotalCents),
		surcharge: zero,
		taxExclusive: amount(taxCents),
		taxInclusive: zero,
		total: amount(subtotalCents + taxCents),
	});
	const recurring = {
		interval: "month",
		intervalCount: 1,
		isProrated: false,
		trial: null,
	} as const;

	test("shows price and tax only when the live session charges tax", () => {
		expect(
			checkoutTotalsRows({
				recurring: { ...recurring, dueNext: totals(500, 44) },
				total: totals(500, 44),
			}),
		).toEqual([
			{ label: "Subtotal", amount: "$5.00" },
			{ label: "Tax", amount: "$0.44" },
			{ label: "Total due today", amount: "$5.44", emphasis: true },
		]);
		expect(
			checkoutTotalsRows({
				recurring: { ...recurring, dueNext: totals(500, 0) },
				total: totals(500, 0),
			}),
		).toEqual([{ label: "Total due today", amount: "$5.00", emphasis: true }]);
	});

	test("shows a trial's first charge with its tax", () => {
		const trial = { trialEnd: 1_800_000_000, trialPeriodDays: 7 };
		expect(
			checkoutTotalsRows({
				recurring: { ...recurring, trial, dueNext: totals(500, 44) },
				total: totals(0, 0),
			}),
		).toEqual([
			{ label: "Total due today", amount: "$0.00", emphasis: true },
			{ label: "Subtotal", amount: "$5.00" },
			{ label: "Tax", amount: "$0.44" },
			{ label: "Due after trial", amount: "$5.44", emphasis: true },
		]);
	});

	function checkoutResult(
		overrides: Partial<Extract<CheckoutOperationResult, { flow_type: "checkout_session" }>>,
	): CheckoutOperationResult {
		return {
			flow_type: "checkout_session",
			funding_source: "stripe",
			action_url: null,
			checkout_url: "",
			client_secret: null,
			...overrides,
		};
	}

	test("prefers the action_url for hosted Checkout redirects", () => {
		const result = checkoutResult({
			action_url: "https://checkout.stripe.com/primary",
			checkout_url: "https://checkout.stripe.com/secondary",
		});

		expect(checkoutRedirectUrl(result)).toBe("https://checkout.stripe.com/primary");
	});

	test("reads payment settlement only from a completed Checkout Session", () => {
		const cases: ReadonlyArray<
			[StripeCheckoutStatus, ReturnType<typeof completedCheckoutPaymentStatus>]
		> = [
			[{ type: "open" }, null],
			[{ type: "expired" }, null],
			[{ type: "complete", paymentStatus: "paid" }, "paid"],
			[{ type: "complete", paymentStatus: "unpaid" }, "unpaid"],
			[{ type: "complete", paymentStatus: "no_payment_required" }, "no_payment_required"],
		];

		for (const [status, expected] of cases) {
			expect(completedCheckoutPaymentStatus(status)).toBe(expected);
		}
	});

	test("starts with hosted Checkout when Stripe.js cannot be configured", () => {
		expect(checkoutUiModeForPublishableKey(undefined)).toBe("hosted");
		expect(checkoutUiModeForPublishableKey("pk_test_browser")).toBe("custom");
	});
});
