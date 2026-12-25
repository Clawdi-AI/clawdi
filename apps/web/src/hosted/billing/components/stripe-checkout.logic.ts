import type { StripeCheckoutSession, StripeCheckoutStatus } from "@stripe/stripe-js";
import type { CheckoutOperationResult } from "@/hosted/billing/billing-client";

export { checkoutSessionClientSecret } from "@/hosted/billing/stripe-client-secret";

export const CHECKOUT_ELEMENTS_UI_MODE = "custom";
export const HOSTED_CHECKOUT_UI_MODE = "hosted";

export type StripeCheckoutPaymentStatus = Extract<
	StripeCheckoutStatus,
	{ type: "complete" }
>["paymentStatus"];

export function completedCheckoutPaymentStatus(
	status: StripeCheckoutStatus,
): StripeCheckoutPaymentStatus | null {
	return status.type === "complete" ? status.paymentStatus : null;
}

export type CheckoutTotalsRow = { label: string; amount: string; emphasis?: boolean };

function priceAndTaxRows(
	totals: Pick<StripeCheckoutSession["total"], "subtotal" | "taxExclusive">,
): CheckoutTotalsRow[] {
	return totals.taxExclusive.minorUnitsAmount > 0
		? [
				{ label: "Subtotal", amount: totals.subtotal.amount },
				{ label: "Tax", amount: totals.taxExclusive.amount },
			]
		: [];
}

/**
 * The amounts Stripe will charge, read from the live session so they follow the address
 * the customer enters. A trial is $0 today, so its first charge is shown with it.
 */
export function checkoutTotalsRows(
	session: Pick<StripeCheckoutSession, "recurring" | "total">,
): CheckoutTotalsRow[] {
	const { recurring, total } = session;
	const today = { label: "Total due today", amount: total.total.amount, emphasis: true };
	if (!recurring?.trial) return [...priceAndTaxRows(total), today];
	return [
		today,
		...priceAndTaxRows(recurring.dueNext),
		{ label: "Due after trial", amount: recurring.dueNext.total.amount, emphasis: true },
	];
}

export function checkoutUiModeForPublishableKey(
	publishableKey: string | undefined,
): typeof CHECKOUT_ELEMENTS_UI_MODE | typeof HOSTED_CHECKOUT_UI_MODE {
	return publishableKey ? CHECKOUT_ELEMENTS_UI_MODE : HOSTED_CHECKOUT_UI_MODE;
}

export function checkoutRedirectUrl(result: CheckoutOperationResult): string | null {
	return result.flow_type === "checkout_session"
		? result.action_url || result.checkout_url || null
		: result.checkout_url || null;
}
