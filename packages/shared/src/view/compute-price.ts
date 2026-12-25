import type { DeployComponents } from "../api";

type BillingOffer = DeployComponents["schemas"]["V2BillingOfferResponse"];
type ComputePlanChangeQuoteResponse =
	DeployComponents["schemas"]["V2ComputePlanChangeQuoteResponse"];

import {
	billingTermLabel,
	billingTermSuffix,
	formatCents,
	formatUsdExact,
	negativeDecimalMagnitude,
} from "./billing-format";
export type ComputePricePresentation = {
	primary: string;
	secondary: string;
	savings: string | null;
};

export type DeployAmountPresentation = {
	amount: string;
	/** Only when the amount includes calculated tax. */
	tax?: string;
	caption: string | null;
	detail: string | null;
};

/** Listed plan prices are pre-tax; tax is added on top where it applies. */
export const PRICES_EXCLUDE_TAX_COPY = "Prices exclude applicable tax.";

/** Wallet-paid AI usage is taxed once a month, from the wallet balance. */
export const AI_USAGE_EXCLUDES_TAX_COPY =
	"AI usage prices exclude applicable tax, which is taken from your wallet monthly.";

export const quoteTaxCopy = {
	subtotal: "Subtotal",
	tax: "Tax",
	included: (tax: string) => `Includes ${tax} tax`,
} as const;

export type QuoteTaxSummary = { subtotal: string; tax: string };

/**
 * The tax a subscription or plan-change quote includes in its charged amount, or null
 * when there is none to show: hosted sends no `tax_cents` unless tax was calculated.
 */
export function quoteTaxSummary(
	quote: Pick<ComputePlanChangeQuoteResponse, "subtotal_cents" | "tax_cents"> | null | undefined,
): QuoteTaxSummary | null {
	const { subtotal_cents: subtotalCents, tax_cents: taxCents } = quote ?? {};
	if (typeof subtotalCents !== "number" || typeof taxCents !== "number" || taxCents <= 0) {
		return null;
	}
	return { subtotal: formatCents(subtotalCents), tax: formatCents(taxCents) };
}

export type CardTrialPricePresentation = {
	label: string;
	summary: string;
};

export function cardTrialPricePresentation(
	recurringPrice: string,
	trialDays: number | null | undefined,
): CardTrialPricePresentation | null {
	if (typeof trialDays !== "number" || !Number.isInteger(trialDays) || trialDays < 1) {
		return null;
	}
	const label = `${trialDays}-day free trial`;
	return {
		label,
		summary: `${label}, then ${recurringPrice}`,
	};
}

function monthlyPrice(offer: BillingOffer): string {
	return `${formatCents(offer.effective_monthly_price_cents)}/mo`;
}

export function computePricePresentation(
	offer: BillingOffer,
	offers: readonly BillingOffer[],
): ComputePricePresentation {
	if (offer.billing_term_months === 1) {
		return {
			primary: monthlyPrice(offer),
			secondary: "Billed monthly",
			savings: null,
		};
	}

	const monthlyOffer = offers.find((candidate) => candidate.billing_term_months === 1);
	const comparisonIsCheaper =
		monthlyOffer !== undefined &&
		offer.effective_monthly_price_cents < monthlyOffer.effective_monthly_price_cents;
	const undiscountedTermPrice = monthlyOffer
		? monthlyOffer.price_cents * offer.billing_term_months
		: null;
	const savingsCents =
		comparisonIsCheaper && undiscountedTermPrice !== null
			? undiscountedTermPrice - offer.price_cents
			: 0;
	return {
		primary: `${formatCents(offer.price_cents)}${billingTermSuffix(offer.billing_term_months)}`,
		secondary: monthlyPrice(offer),
		savings: savingsCents > 0 ? `save ${formatCents(savingsCents)}` : null,
	};
}

export function cardDeployAmountPresentation(offer: BillingOffer): DeployAmountPresentation {
	const price = `${formatCents(offer.price_cents)}${billingTermSuffix(offer.billing_term_months)}`;
	const trial = cardTrialPricePresentation(price, offer.card_trial_period_days);
	if (trial) {
		return { amount: trial.label, caption: `then ${price}`, detail: null };
	}
	if (offer.billing_term_months === 1) {
		return {
			amount: price,
			caption: "Billed monthly",
			detail: null,
		};
	}
	if (offer.billing_term_months === 12) {
		return {
			amount: price,
			caption: `${monthlyPrice(offer)}, billed annually`,
			detail: null,
		};
	}
	return {
		amount: price,
		caption: `${monthlyPrice(offer)}, billed ${billingTermLabel(offer.billing_term_months).toLowerCase()}`,
		detail: null,
	};
}

/** Exact Wallet debit asserted by a subscription quote. */
export type WalletDebitSummary = {
	balanceBeforeUsd: string;
	debitAmountUsd: string;
	balanceAfterUsd: string;
};

export function walletDebitShortfallUsd(
	summary: WalletDebitSummary | null | undefined,
): string | null {
	if (!summary) return null;
	return negativeDecimalMagnitude(summary.balanceAfterUsd);
}

export const walletDebitEquationCopy = {
	balanceBefore: "Balance before",
	exactDebit: "Exact debit",
	balanceAfter: "Balance after",
} as const;

export function walletDebitEquationLabel(summary: WalletDebitSummary): string {
	return `${formatUsdExact(summary.balanceBeforeUsd)} minus ${formatUsdExact(summary.debitAmountUsd)} equals ${formatUsdExact(summary.balanceAfterUsd)}`;
}

export function walletDeployAmountPresentation({
	billingTermMonths,
	state,
	tax = null,
	walletDebit,
}: {
	billingTermMonths: number;
	state: "loading" | "error" | "ready";
	tax?: QuoteTaxSummary | null;
	walletDebit: WalletDebitSummary | null;
}): DeployAmountPresentation {
	if (state === "error") {
		return { amount: "Quote unavailable", caption: null, detail: null };
	}
	if (state === "loading" || !walletDebit) {
		return { amount: "Debit today: —", caption: "Getting quote…", detail: null };
	}

	const shortfallUsd = walletDebitShortfallUsd(walletDebit);
	return {
		amount: `Debit today: ${formatUsdExact(walletDebit.debitAmountUsd)}`,
		...(tax ? { tax: quoteTaxCopy.included(tax.tax) } : {}),
		caption: `From wallet · renews ${billingTermMonths === 12 ? "yearly" : "monthly"}`,
		detail:
			shortfallUsd === null
				? null
				: `Available ${formatUsdExact(walletDebit.balanceBeforeUsd)} · short ${formatUsdExact(shortfallUsd)}`,
	};
}
