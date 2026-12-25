"use client";

import {
	BillingAddressElement,
	CheckoutElementsProvider,
	ExpressCheckoutElement,
	PaymentElement,
	useCheckoutElements,
} from "@stripe/react-stripe-js/checkout";
import type {
	Stripe,
	StripeCheckoutElementsSdkOptions,
	StripeCheckoutStatus,
	StripeExpressCheckoutElementConfirmEvent,
} from "@stripe/stripe-js";
import { AlertCircle, CreditCard, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useDialogExitLifecycle } from "@/components/ui/use-dialog-exit-lifecycle";
import { cardTrialPricePresentation } from "@/hosted/billing/deploy/deploy-price-presentation";
import { getStripe, resetStripeCache } from "@/hosted/billing/stripe";
import { useStripeAppearance } from "@/hosted/billing/stripe-appearance";
import type { CheckoutSessionClientSecret } from "@/hosted/billing/stripe-client-secret";
import { env } from "@/lib/env";
import {
	type CheckoutTotalsRow,
	checkoutTotalsRows,
	completedCheckoutPaymentStatus,
	type StripeCheckoutPaymentStatus,
} from "./stripe-checkout.logic";

export type StripeCheckoutSummary = {
	detail: string;
	planName: string;
	priceLabel: string;
	termLabel: string;
	trialDays: number | null;
};

type StripeCheckoutDialogProps = {
	clientSecret: CheckoutSessionClientSecret | null;
	description: string;
	onComplete: (paymentStatus: StripeCheckoutPaymentStatus) => void;
	onExpired: () => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	summary: StripeCheckoutSummary | null;
	title: string;
	cardlessTrial?: boolean;
	submitLabel?: (total: string) => string;
	onSubmittingChange?: (submitting: boolean) => void;
};

type DialogState = "loading" | "ready" | "error";
type RetainedCheckout = Pick<
	StripeCheckoutDialogProps,
	"cardlessTrial" | "clientSecret" | "description" | "summary" | "title"
>;

function CheckoutSummaryPanel({ summary }: { summary: StripeCheckoutSummary | null }) {
	if (!summary) return null;
	const trial = cardTrialPricePresentation(summary.priceLabel, summary.trialDays);

	return (
		<div className="rounded-lg border bg-muted/30 p-4">
			<div className="flex items-start gap-3">
				<div className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-background text-primary">
					<CreditCard className="size-4" />
				</div>
				<div className="min-w-0 flex-1">
					<p className="text-xs text-muted-foreground">Order summary</p>
					<div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
						<div className="min-w-0">
							<p className="truncate font-medium">{summary.planName}</p>
							<p className="text-xs text-muted-foreground">{summary.detail}</p>
						</div>
						<div className="text-left sm:text-right">
							<p className="text-sm font-medium tabular-nums sm:max-w-64">
								{trial?.summary ?? summary.priceLabel}
							</p>
							{trial ? null : <p className="text-xs text-muted-foreground">{summary.termLabel}</p>}
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

export function CheckoutTotals({ rows }: { rows: CheckoutTotalsRow[] }) {
	return (
		<dl
			data-hosted="true"
			data-testid="checkout-totals"
			className="flex flex-col gap-1 text-sm"
			aria-live="polite"
		>
			{rows.map((row) => (
				<div key={row.label} className="flex items-center justify-between gap-4">
					<dt className={row.emphasis ? "font-medium" : "text-muted-foreground"}>{row.label}</dt>
					<dd className={row.emphasis ? "font-medium tabular-nums" : "tabular-nums"}>
						{row.amount}
					</dd>
				</div>
			))}
		</dl>
	);
}

function CheckoutElementForm({
	cardlessTrial,
	submitLabel,
	onComplete,
	onExpired,
	onLoadError,
	onSubmittingChange,
}: {
	cardlessTrial?: boolean;
	submitLabel: (total: string) => string;
	onComplete: (paymentStatus: StripeCheckoutPaymentStatus) => void;
	onExpired: () => void;
	onLoadError: (message: string) => void;
	onSubmittingChange: (submitting: boolean) => void;
}) {
	const checkoutState = useCheckoutElements();
	const [submitting, setSubmitting] = useState(false);
	const [takingLong, setTakingLong] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [collectsTaxAddress, setCollectsTaxAddress] = useState(false);
	const submittingRef = useRef(false);
	const settledRef = useRef(false);
	const loadErrorMessage = checkoutState.type === "error" ? checkoutState.error.message : null;
	const checkout = checkoutState.type === "success" ? checkoutState.checkout : null;
	const settleOnce = useCallback(
		(status: StripeCheckoutStatus): boolean => {
			if (settledRef.current) return true;
			const paymentStatus = completedCheckoutPaymentStatus(status);
			if (!paymentStatus && status.type !== "expired") return false;
			settledRef.current = true;
			if (paymentStatus) onComplete(paymentStatus);
			else onExpired();
			return true;
		},
		[onComplete, onExpired],
	);

	function finishSubmitting() {
		submittingRef.current = false;
		setSubmitting(false);
		setTakingLong(false);
		onSubmittingChange(false);
	}

	useEffect(() => {
		if (!submitting) return;
		const timeout = window.setTimeout(() => setTakingLong(true), 5_000);
		return () => window.clearTimeout(timeout);
	}, [submitting]);

	useEffect(() => {
		if (loadErrorMessage) onLoadError(loadErrorMessage);
	}, [loadErrorMessage, onLoadError]);

	useEffect(() => {
		if (checkout) settleOnce(checkout.status);
	}, [checkout, settleOnce]);

	// A $0 subscription can still require a payment method for future charges.
	const collectsPaymentDetails =
		checkout !== null &&
		(checkout.total.total.minorUnitsAmount !== 0 ||
			(checkout.recurring !== null && !cardlessTrial));
	// The Payment Element collects the address tax needs. Without it, ask for the address
	// here, and keep the form mounted once Stripe has what it needs.
	const missingTaxAddress = checkout !== null && checkout.tax.status !== "ready";
	const needsAddressForm = missingTaxAddress && !collectsPaymentDetails;
	useEffect(() => {
		if (needsAddressForm) setCollectsTaxAddress(true);
	}, [needsAddressForm]);

	if (checkoutState.type === "loading") {
		return (
			<div
				data-hosted="true"
				className="flex min-h-36 items-center gap-2 py-6 text-sm text-muted-foreground"
			>
				<Spinner />
				<span>Loading secure payment form…</span>
			</div>
		);
	}

	if (checkoutState.type === "error") {
		return (
			<Alert data-hosted="true" variant="destructive">
				<AlertCircle />
				<AlertDescription>We couldn't load the secure payment form. Try again.</AlertDescription>
			</Alert>
		);
	}

	const { checkout: readyCheckout } = checkoutState;
	// Stripe clears `canConfirm` while an address change is recalculating the total. Wallet
	// buttons confirm with their own address and show the total in the wallet's sheet.
	const canConfirm = readyCheckout.canConfirm && !missingTaxAddress;

	async function confirmCheckout(
		expressCheckoutConfirmEvent?: StripeExpressCheckoutElementConfirmEvent,
	) {
		if (submittingRef.current || (!expressCheckoutConfirmEvent && !canConfirm)) return;
		submittingRef.current = true;
		setSubmitting(true);
		onSubmittingChange(true);
		setError(null);
		try {
			const result = await readyCheckout.confirm({
				redirect: "if_required",
				expressCheckoutConfirmEvent,
			});
			if (result.type === "error") {
				setError(result.error.message || "We couldn't confirm this payment. Try again.");
				finishSubmitting();
				return;
			}
			if (settleOnce(result.session.status)) return;
			setError("Stripe needs another step before this checkout can finish.");
			finishSubmitting();
		} catch {
			setError("We couldn't reach Stripe. Check your connection and try again.");
			finishSubmitting();
		}
	}

	return (
		<div data-hosted="true" className="flex flex-col gap-4">
			{collectsPaymentDetails ? (
				<>
					<ExpressCheckoutElement
						options={{
							buttonHeight: 44,
							buttonTheme: {},
							buttonType: {},
							layout: { maxColumns: 2, maxRows: 1 },
							paymentMethodOrder: ["apple_pay", "google_pay", "link"],
							paymentMethods: {
								applePay: "auto",
								googlePay: "auto",
								link: "auto",
								amazonPay: "never",
								klarna: "never",
								paypal: "never",
							},
						}}
						onConfirm={confirmCheckout}
					/>
					<PaymentElement
						options={{
							layout: { type: "tabs", defaultCollapsed: false },
						}}
					/>
				</>
			) : needsAddressForm || collectsTaxAddress ? (
				<BillingAddressElement />
			) : null}
			<CheckoutTotals rows={checkoutTotalsRows(readyCheckout)} />
			{missingTaxAddress ? (
				<p className="text-xs text-muted-foreground" role="status">
					Enter your billing address to calculate tax.
				</p>
			) : null}
			{error ? (
				<Alert data-hosted="true" variant="destructive">
					<AlertCircle />
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			) : null}
			{takingLong ? (
				<p className="text-sm text-muted-foreground" role="status">
					Your payment is still being confirmed. Keep this checkout open; we’ll continue as soon as
					Stripe responds.
				</p>
			) : null}
			<div className="flex justify-end">
				<Button
					type="button"
					onClick={() => void confirmCheckout()}
					disabled={submitting || !canConfirm}
				>
					{submitting ? (
						<>
							<Spinner data-icon="inline-start" /> Confirming payment…
						</>
					) : collectsPaymentDetails || !readyCheckout.recurring?.trial ? (
						submitLabel(readyCheckout.total.total.amount)
					) : (
						"Start free trial"
					)}
				</Button>
			</div>
		</div>
	);
}

export function StripeCheckoutDialog({
	submitLabel = () => "Subscribe",
	onSubmittingChange,
	cardlessTrial,
	clientSecret,
	description,
	onComplete,
	onExpired,
	onOpenChange,
	open,
	summary,
	title,
}: StripeCheckoutDialogProps) {
	const key = env.VITE_STRIPE_PUBLISHABLE_KEY;
	const [stripe, setStripe] = useState<Stripe | null>(null);
	const [state, setState] = useState<DialogState>("loading");
	const [message, setMessage] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [checkoutSubmitting, setCheckoutSubmitting] = useState(false);
	const checkout = {
		cardlessTrial,
		clientSecret,
		description,
		summary,
		title,
	} satisfies RetainedCheckout;
	const exit = useDialogExitLifecycle<RetainedCheckout>({
		open,
		value: checkout,
		emptyValue: { clientSecret: null, description: "", summary: null, title: "" },
	});
	const appearance = useStripeAppearance(open);

	const renderedCheckout = exit.renderedValue;
	const renderedClientSecret = renderedCheckout.clientSecret;

	const completeCheckout = useCallback(
		(paymentStatus: StripeCheckoutPaymentStatus) => {
			exit.beginClose();
			onComplete(paymentStatus);
		},
		[exit.beginClose, onComplete],
	);
	const expireCheckout = useCallback(() => {
		exit.beginClose();
		onExpired();
	}, [exit.beginClose, onExpired]);

	const handleProviderLoadError = useCallback(() => {
		setState("error");
		setMessage("We couldn't load the secure payment form. Try again.");
	}, []);

	useEffect(() => {
		if (!open || !renderedClientSecret) return;
		let cancelled = false;
		setCheckoutSubmitting(false);
		setStripe(null);
		setMessage(null);
		setState("loading");
		void (async () => {
			if (!key) {
				if (!cancelled) {
					setState("error");
					setMessage("We couldn't load the secure payment form. Try again.");
				}
				return;
			}
			try {
				const nextStripe = await getStripe(key);
				if (!nextStripe) {
					throw new Error("Stripe couldn't load. Refresh and try again.");
				}
				if (cancelled) return;
				setStripe(nextStripe);
				setState("ready");
			} catch {
				resetStripeCache();
				if (!cancelled) {
					setState("error");
					setMessage("We couldn't load the secure payment form. Try again.");
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [attempt, key, open, renderedClientSecret]);

	const providerOptions = useMemo<StripeCheckoutElementsSdkOptions | null>(() => {
		if (!renderedClientSecret) return null;
		return {
			clientSecret: renderedClientSecret,
			elementsOptions: {
				appearance,
				loader: "auto",
			},
		};
	}, [appearance, renderedClientSecret]);

	function requestOpenChange(nextOpen: boolean) {
		if (!nextOpen && checkoutSubmitting) return;
		if (nextOpen) exit.beginOpen();
		else exit.beginClose();
		onOpenChange(nextOpen);
	}

	return (
		<Dialog
			open={open}
			onOpenChange={requestOpenChange}
			onOpenChangeComplete={(nextOpen) => {
				if (!nextOpen) {
					exit.completeClose();
					setStripe(null);
					setMessage(null);
					setState("loading");
					setCheckoutSubmitting(false);
				}
			}}
		>
			<DialogContent
				className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
				data-hosted="true"
				showCloseButton={!checkoutSubmitting}
			>
				<DialogHeader>
					<DialogTitle>{renderedCheckout.title}</DialogTitle>
					<DialogDescription>{renderedCheckout.description}</DialogDescription>
				</DialogHeader>
				<CheckoutSummaryPanel summary={renderedCheckout.summary} />
				<Separator />
				{state === "ready" && stripe && providerOptions ? (
					<CheckoutElementsProvider
						key={`${renderedClientSecret}:${attempt}`}
						stripe={stripe}
						options={providerOptions}
					>
						<CheckoutElementForm
							cardlessTrial={renderedCheckout.cardlessTrial}
							submitLabel={submitLabel}
							onComplete={completeCheckout}
							onExpired={expireCheckout}
							onLoadError={handleProviderLoadError}
							onSubmittingChange={(submitting) => {
								setCheckoutSubmitting(submitting);
								onSubmittingChange?.(submitting);
							}}
						/>
					</CheckoutElementsProvider>
				) : state === "error" ? (
					<Alert data-hosted="true" variant="destructive">
						<AlertCircle />
						<AlertDescription className="flex flex-col items-start gap-3">
							<span>{message ?? "We couldn't load the secure checkout."}</span>
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										resetStripeCache();
										setAttempt((value) => value + 1);
									}}
								>
									<RefreshCw data-icon="inline-start" /> Retry payment form
								</Button>
							</div>
						</AlertDescription>
					</Alert>
				) : (
					<div
						data-hosted="true"
						className="flex min-h-36 items-center gap-2 py-6 text-sm text-muted-foreground"
					>
						<Spinner />
						<span>{message ?? "Loading secure checkout…"}</span>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
