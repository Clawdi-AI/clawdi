"use client";

import { quoteTaxCopy } from "@clawdi/shared/view";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CreditCard, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSettingsEditState } from "@/components/settings-edit-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CheckoutTotals } from "@/hosted/billing/components/stripe-checkout-dialog";
import { formatCents } from "@/hosted/billing/format";
import { billingKeys } from "@/hosted/billing/query-keys";
import { useSensitiveWalletSnapshot } from "@/hosted/billing/sensitive-actions";
import {
	type PaymentIntentClientSecret,
	walletAutoReloadPaymentIntentClientSecret,
} from "@/hosted/billing/stripe-client-secret";
import {
	type PaymentOutcome,
	StripePaymentForm,
} from "@/hosted/billing/wallet/stripe-payment-form";
import { buildWalletAutoReloadReturnUrl } from "@/hosted/billing/wallet/top-up-return.logic";
import type { WalletCacheSnapshot } from "@/hosted/billing/wallet/wallet-cache";

/**
 * SCA / decline-recovery control for a pending auto-reload. When the wallet
 * carries pending `auto_reload_action` metadata, the user can complete the bank
 * confirmation (SCA) or retry a declined charge right here. The PaymentIntent
 * secret is fetched outside QueryCache and kept only in this component while
 * Stripe Elements is mounted.
 *
 * On success the wallet refetch clears `auto_reload_action`, so this control
 * unmounts itself. Without a `client_secret` (backend couldn't attach one) it
 * degrades to manual-top-up guidance.
 */
export function AutoReloadActionConfirm({
	wallet,
	onTopUp,
	initialClientSecret,
	onDiscardClientSecret,
}: {
	wallet: WalletCacheSnapshot;
	onTopUp?: () => void;
	initialClientSecret?: PaymentIntentClientSecret | null;
	onDiscardClientSecret?: () => void;
}) {
	const qc = useQueryClient();
	const walletSnapshot = useSensitiveWalletSnapshot();
	const [confirming, setConfirming] = useState(false);
	const [paymentSubmitting, setPaymentSubmitting] = useState(false);
	const [clientSecret, setClientSecret] = useState<PaymentIntentClientSecret | null>(
		() => initialClientSecret ?? null,
	);
	const [secretUnavailable, setSecretUnavailable] = useState(false);
	useSettingsEditState({
		dirty: false,
		busy: walletSnapshot.isPending || (confirming && paymentSubmitting),
	});

	const action = wallet.auto_reload_action;
	useEffect(() => {
		if (initialClientSecret) {
			setClientSecret(initialClientSecret);
			setSecretUnavailable(false);
		}
	}, [initialClientSecret]);

	useEffect(() => {
		if (!action) {
			setClientSecret(null);
			setConfirming(false);
			setSecretUnavailable(false);
		}
	}, [action]);

	if (!action) return null;
	const actionAttemptId = action.attempt_id;

	const declined = action.error_code != null;
	const variant = declined ? "destructive" : "default";
	const title = declined ? "Last auto-reload was declined" : "Confirm your last auto-reload";
	const { amount_cents: amountCents, tax_cents: taxCents } = action;
	// An older API does not say what the pending payment charges.
	const attempt = amountCents != null && taxCents != null ? { amountCents, taxCents } : null;
	const amount = formatCents(attempt?.amountCents ?? wallet.auto_reload_amount_cents);
	const charge = attempt ? formatCents(attempt.amountCents + attempt.taxCents) : amount;

	function onComplete(status: PaymentOutcome) {
		// The wallet snapshot resolves `auto_reload_action` once the PaymentIntent
		// settles; refetch balance + activity so this control clears itself.
		qc.invalidateQueries({ queryKey: billingKeys.wallet });
		qc.invalidateQueries({ queryKey: billingKeys.transactions });
		setPaymentSubmitting(false);
		setConfirming(false);
		setClientSecret(null);
		onDiscardClientSecret?.();
		toast.success(status === "succeeded" ? "Payment confirmed" : "Payment processing", {
			description:
				status === "succeeded"
					? "Your auto-reload top-up went through."
					: "We’ll credit your wallet once it settles.",
		});
	}

	function cancelConfirmation() {
		setPaymentSubmitting(false);
		setConfirming(false);
		setClientSecret(null);
		onDiscardClientSecret?.();
	}

	async function beginConfirmation() {
		if (walletSnapshot.isPending) return;
		if (clientSecret) {
			setConfirming(true);
			return;
		}
		try {
			const latest = await walletSnapshot.execute();
			const latestAction = latest.auto_reload_action;
			const secret =
				latestAction?.attempt_id === actionAttemptId
					? walletAutoReloadPaymentIntentClientSecret(latestAction)
					: null;
			if (!secret) {
				setSecretUnavailable(true);
				toast.error("Payment confirmation unavailable", {
					description: "Top up manually or refresh the wallet and try again.",
				});
				return;
			}
			setClientSecret(secret);
			setSecretUnavailable(false);
			setConfirming(true);
		} catch {
			toast.error("Couldn’t load payment confirmation", {
				description: "Check your connection and try again.",
			});
		}
	}

	// No client secret → we can't drive the confirmation; point at a manual top-up.
	if (secretUnavailable) {
		return (
			<Alert data-hosted="true" variant={variant}>
				<AlertCircle />
				<AlertTitle>{title}</AlertTitle>
				<AlertDescription className="flex flex-col items-start gap-3">
					<span>
						{declined
							? "Update your card or top up manually. Auto-reload pauses after repeated declines; Clawdi AI and wallet-funded compute still use the remaining balance."
							: "Your bank is still confirming the last auto-reload. Clawdi AI and wallet-funded compute still use the remaining balance until it clears."}
					</span>
					{onTopUp ? (
						<Button type="button" size="sm" onClick={onTopUp}>
							<CreditCard /> Top up manually
						</Button>
					) : null}
				</AlertDescription>
			</Alert>
		);
	}

	return (
		<Alert data-hosted="true" variant={variant}>
			<AlertCircle />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription className="flex flex-col items-start gap-3">
				<span>
					{declined
						? `Your saved card was declined. Retry the ${amount} top-up before the remaining balance runs out.`
						: `Your bank asked to confirm this ${amount} top-up. Complete it before the remaining balance runs out.`}
				</span>
				{confirming && clientSecret ? (
					<div className="flex w-full flex-col gap-3">
						{attempt ? (
							<CheckoutTotals
								rows={[
									{ label: "Amount", amount },
									{ label: quoteTaxCopy.tax, amount: formatCents(attempt.taxCents) },
									{ label: "Total", amount: charge, emphasis: true },
								]}
							/>
						) : null}
						<StripePaymentForm
							clientSecret={clientSecret}
							returnUrl={buildWalletAutoReloadReturnUrl}
							onComplete={onComplete}
							onCancel={cancelConfirmation}
							summary={attempt ? undefined : `Auto-reload charge: ${charge}`}
							submitLabel={`${declined ? "Retry" : "Confirm"} ${charge} payment`}
							onSubmittingChange={setPaymentSubmitting}
						/>
					</div>
				) : (
					<Button
						type="button"
						size="sm"
						onClick={() => void beginConfirmation()}
						disabled={walletSnapshot.isPending}
					>
						{walletSnapshot.isPending ? (
							<>Loading payment…</>
						) : declined ? (
							<>
								<RefreshCw /> Retry payment
							</>
						) : (
							<>
								<CreditCard /> Confirm payment
							</>
						)}
					</Button>
				)}
			</AlertDescription>
		</Alert>
	);
}
