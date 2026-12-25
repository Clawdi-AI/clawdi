import type { DeployComponents } from "../api";
import { formatShortDate } from "./format";

type WalletTransaction = DeployComponents["schemas"]["V2WalletTransactionItemResponse"];

export function transactionDocumentAction(transaction: WalletTransaction) {
	return transaction.receipt_url
		? { label: "Receipt", url: transaction.receipt_url }
		: transaction.hosted_invoice_url
			? { label: "Invoice", url: transaction.hosted_invoice_url }
			: null;
}

import { formatUsdExact } from "./billing-format";
import { computeTierLabel } from "./compute-subscriptions";

const KIND_LABELS: Record<string, string> = {
	topup: "Top-up",
	auto_reload: "Auto-reload",
	x402: "USDC top-up",
	grant_signup: "Grant",
	admin_adjust: "Adjustment",
	refund: "Refund",
	store_topup: "In-app purchase",
	store_refund: "In-app purchase refund",
	compute_charge: "Compute charge",
	compute_credit: "Compute credit",
	usage_tax: "Sales tax on AI usage",
};

const PAYMENT_SOURCE_LABELS: Record<string, string> = {
	wallet: "Wallet",
	card: "Card",
	usdc: "USDC",
	store: "App store",
	unknown: "Unknown",
	multiple: "Multiple methods",
	us_bank_account: "US bank account",
	sepa_debit: "SEPA Direct Debit",
	bacs_debit: "Bacs Direct Debit",
	acss_debit: "ACSS Direct Debit",
	au_becs_debit: "BECS Direct Debit",
	customer_balance: "Bank transfer",
	paypal: "PayPal",
	cashapp: "Cash App",
	ideal: "iDEAL",
	alipay: "Alipay",
	wechat_pay: "WeChat Pay",
};

export function transactionPaymentSourceLabel(source: WalletTransaction["funding"]): string {
	if (source === null) return "—";
	return (
		PAYMENT_SOURCE_LABELS[source] ??
		source.replaceAll("_", " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
	);
}

export function transactionKindLabel(kind: string): string {
	return KIND_LABELS[kind] ?? "Other transaction";
}

export function transactionSignedAmount(transaction: WalletTransaction): string {
	const amount = formatUsdExact(transaction.amount.trim().replace(/^[+-]/, ""));
	return amount === "—" ? amount : `${transaction.direction === "credit" ? "+" : "−"}${amount}`;
}

/** Usage tax covers a UTC month; the viewer's timezone must not move it to another one. */
function formatUtcMonth(value: string): string {
	return new Date(value).toLocaleDateString(undefined, {
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	});
}

export function transactionDetails(transaction: WalletTransaction): string[] {
	if (transaction.kind === "usage_tax") {
		const month = transaction.context?.period_start;
		return month ? [formatUtcMonth(month)] : [];
	}
	if (!transaction.kind.startsWith("compute_")) return [];
	const context = transaction.context;
	if (!context) return ["Plan · Deleted agent", "—"];
	const plan =
		context.plan === "compute_basic" || context.plan === "compute_performance"
			? computeTierLabel(context.plan)
			: "Plan";
	const agent = context.deployment_id && context.agent_name ? context.agent_name : "Deleted agent";
	const period =
		context.period_start || context.period_end
			? `${formatShortDate(context.period_start)} – ${formatShortDate(context.period_end)}`
			: "—";
	return [`${plan} · ${agent}`, period];
}

const STATUS_LABELS: Record<string, string> = {
	applied: "Completed",
	paid: "Paid",
	succeeded: "Completed",
	pending: "Pending",
	processing: "Processing",
	failed: "Failed",
	refunded: "Refunded",
	waived: "Waived",
	void: "Void",
	open: "Open",
	draft: "Draft",
	uncollectible: "Uncollectible",
};

export function transactionStatusLabel(status: string): string {
	return STATUS_LABELS[status] ?? "Processing";
}

export function transactionStatusTone(
	status: string,
): "success" | "warning" | "destructive" | "neutral" {
	if (["applied", "paid", "succeeded"].includes(status)) return "success";
	if (["pending", "processing", "open", "draft"].includes(status)) return "warning";
	if (["failed", "uncollectible"].includes(status)) return "destructive";
	return "neutral";
}
