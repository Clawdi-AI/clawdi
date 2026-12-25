"use client";

import { validateHostedDeployPersona } from "@clawdi/shared/api";
import { deployWizardClasses } from "@clawdi/shared/ui";
import {
	agentSurfaceCopy,
	DEPLOY_CHANNEL_COPY,
	deployComputeResourceLabels,
	deployConfigurationSummary,
	deployFormCopy,
	PRICES_EXCLUDE_TAX_COPY,
	quoteTaxSummary,
	resolveDeployChannel,
} from "@clawdi/shared/view";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
	Cpu,
	CreditCard,
	Package,
	RefreshCw,
	Rocket,
	Settings2,
	TriangleAlert,
	WalletCards,
	Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { type ApiErrorNormalizer, ApiErrorPanel } from "@/components/api-error-panel";
import {
	ENTITY_CHOICE_GRID_CLASS,
	EntityAddCard,
	EntityChoiceCard,
} from "@/components/entity-card";
import { EntityIcon } from "@/components/entity-icon";
import { IconChip } from "@/components/icon-chip";
import { PageHeader } from "@/components/page-header";
import { CENTERED_PAGE_WIDTH_CLASS } from "@/components/page-width";
import { SettingsSection } from "@/components/settings-section";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { UnsavedNavigationGuard } from "@/components/unsaved-navigation-guard";
import { useBillingClient } from "@/hosted/billing/billing-client";
import {
	type CheckoutReturnNavigationResult,
	type CheckoutReturnNavigationTarget,
	useCheckoutReturnHandler,
} from "@/hosted/billing/checkout-return";
import {
	CHECKOUT_ELEMENTS_UI_MODE,
	checkoutRedirectUrl,
	checkoutSessionClientSecret,
	checkoutUiModeForPublishableKey,
} from "@/hosted/billing/components/stripe-checkout.logic";
import {
	StripeCheckoutDialog,
	type StripeCheckoutSummary,
} from "@/hosted/billing/components/stripe-checkout-dialog";
import { TermSwitcher } from "@/hosted/billing/components/term-switcher";
import type {
	BillingOffer,
	ComputePlanSlug,
	DeployRequest,
	Plan,
} from "@/hosted/billing/contracts";
import {
	navigateToAcceptedDeployment,
	navigateToAcceptedDeploymentRequest,
} from "@/hosted/billing/deploy/accepted-deployment-navigation";
import {
	DEFAULT_DEPLOY_AI_ACCESS_MODE,
	DEFAULT_DEPLOY_PRIMARY_MODEL,
	DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
	DEFAULT_DEPLOY_RUNTIME,
	deployAgentNameAfterRuntimeChange,
} from "@/hosted/billing/deploy/deploy-defaults";
import {
	type DeployWizardDirtyState,
	deployWizardDraftIsDirty,
} from "@/hosted/billing/deploy/deploy-dirty-state";
import {
	type ComputePricePresentation,
	cardDeployAmountPresentation,
	cardTrialPricePresentation,
	computePricePresentation,
	type DeployAmountPresentation,
	walletDeployAmountPresentation,
} from "@/hosted/billing/deploy/deploy-price-presentation";
import {
	buildHostedDeployRequest,
	DEPLOY_AGENT_NAME_MAX_LENGTH,
	type DeployAiFields,
} from "@/hosted/billing/deploy/deploy-request";
import {
	browserLanguage,
	browserTimezone,
	fallbackTimezones,
	LANGUAGE_OPTIONS,
	LANGUAGE_SELECT_ITEMS,
	mergeTimezoneOptions,
	supportedTimezones,
	TimezoneCombobox,
} from "@/hosted/billing/deploy/language-timezone-controls";
import {
	billingErrorDetail,
	billingErrorNormalizer,
	deploymentRequestTerminalOutcome,
	deploySubmissionErrorPresentation,
	isIdempotencyKeyReusedError,
	isReusableSubscriptionUnavailableError,
	normalizeBillingError,
} from "@/hosted/billing/errors";
import { billingTermLabel, billingTermSuffix, formatCents } from "@/hosted/billing/format";
import {
	refreshCheckoutReturnQueries,
	useIncludedBasicAvailability,
	useManagedModelCatalog,
	usePlans,
	useResolveDeploymentRequest,
	useSubscriptionCreateQuote,
	useTrialOffer,
} from "@/hosted/billing/hooks";
import {
	forgetIdempotencyAttempt,
	forgetIdempotencyAttemptByKey,
	type IdempotencyAttempt,
	idempotencyAttemptFor,
	idempotencyFingerprint,
	newIdempotencyKey,
} from "@/hosted/billing/idempotency";
import { billingKeys } from "@/hosted/billing/query-keys";
import { useSensitiveCreateSubscription } from "@/hosted/billing/sensitive-actions";
import type { CheckoutSessionClientSecret } from "@/hosted/billing/stripe-client-secret";
import { useReusableSubscriptions } from "@/hosted/billing/subscription/reusable-subscriptions-query";
import {
	existingSubscriptionCreateSelection,
	resolveSubscriptionSource,
	type SubscriptionCreateSelection,
	type SubscriptionSource,
	supportedBillingTerm,
} from "@/hosted/billing/subscription/subscription-create-adapter";
import { SubscriptionSourcePicker } from "@/hosted/billing/subscription/subscription-source-picker";
import {
	COMPUTE_BASIC_SLUG,
	COMPUTE_PERFORMANCE_SLUG,
	explicitPlanOffers,
	planOffers,
	resolveBasicPlan,
	resolvePerformancePlan,
	selectExplicitOfferForTerm,
	selectOfferForTerm,
} from "@/hosted/billing/subscription/subscription-utils";
import { useActionLock } from "@/hosted/billing/use-action-lock";
import { TopUpDialog } from "@/hosted/billing/wallet/top-up-dialog";
import { walletDebitShortfallUsd } from "@/hosted/billing/wallet/wallet-debit-summary";
import {
	SUBSCRIPTION_WALLET_FUNDING_ERROR_COPY,
	useWalletTopUpDialog,
} from "@/hosted/billing/wallet/wallet-funding";
import { useWalletSnapshot } from "@/hosted/billing/wallet/wallet-query";
import { type HostedRuntime, runtimeBlurb, runtimeDisplayName } from "@/hosted/runtimes";
import { AddProviderDialog } from "@/hosted/v2/ai-providers/add-provider-dialog";
import {
	aiBindingBuildErrorCopy,
	buildAiBindingFields,
} from "@/hosted/v2/ai-providers/ai-provider-binding";
import { useUserAiProviders } from "@/hosted/v2/ai-providers/ai-providers-hooks";
import { AuthBadge, ProviderIcon } from "@/hosted/v2/ai-providers/ai-providers-ui";
import { authCardLabel } from "@/hosted/v2/ai-providers/auth-card-label";
import { ManagedModelPicker } from "@/hosted/v2/ai-providers/managed-model-picker";
import {
	firstModelForProvider,
	MANAGED_AI_CHOICE,
	MANAGED_PROVIDER_ID,
	MANAGED_PROVIDER_LABEL,
	modelDisplayName,
	modelOptionsForProvider,
	providerAvailabilityIssue,
	providerCatalogDescription,
	providerDisplayLabel,
	usableProviders,
} from "@/hosted/v2/ai-providers/model-binding";
import { useAiProviderBindingDraft } from "@/hosted/v2/ai-providers/use-ai-provider-binding-draft";
import { isApiAuthError, normalizeApiError } from "@/lib/api-errors";
import { env } from "@/lib/env";
import { shouldBlockQueryError } from "@/lib/query-state";
import { cn } from "@/lib/utils";

type Compute = "basic" | "performance";
type DeployPaymentMethod = "card" | "wallet";
type NativeDeployCheckout = {
	cardlessTrial: boolean;
	clientSecret: CheckoutSessionClientSecret;
	requestKey: string;
	summary: StripeCheckoutSummary;
	tierLabel: "Basic" | "Performance";
};
type AcceptedDeploymentRecovery = {
	replace: boolean;
	target: CheckoutReturnNavigationTarget;
};
type PaidDeploySelection = {
	billingTermMonths: number;
	computePlanSlug: ComputePlanSlug;
	offer: BillingOffer;
	plan: Plan;
	tierLabel: "Basic" | "Performance";
};
const DEPLOY_PAGE_CLASS = cn(CENTERED_PAGE_WIDTH_CLASS.page, "flex flex-col gap-6 px-4 lg:px-6");

const aiProviderErrorNormalizer: ApiErrorNormalizer = {
	isAuthError: isApiAuthError,
	normalizeError: (error) => `${normalizeApiError(error)} Clawdi AI still works.`,
};

function computeCheckoutSummary({
	offer,
	termMonths,
	tierLabel,
	trialDays,
}: {
	offer: BillingOffer;
	termMonths: number;
	tierLabel: "Basic" | "Performance";
	trialDays: number | null;
}): StripeCheckoutSummary {
	const effectiveMonthly = formatCents(offer.effective_monthly_price_cents);
	const agentLabel =
		tierLabel === "Basic" ? "additional Cloud Agent on Basic" : "Cloud Agent on Performance";
	return {
		detail:
			termMonths === 1
				? `Per ${agentLabel}, billed monthly.`
				: `${effectiveMonthly}/mo effective per ${agentLabel}.`,
		planName: `${tierLabel} plan`,
		priceLabel: `${formatCents(offer.price_cents)}${billingTermSuffix(termMonths)}`,
		termLabel: billingTermLabel(termMonths),
		trialDays,
	};
}

function ComputePriceBlock({
	presentation,
	testId,
}: {
	presentation: ComputePricePresentation;
	testId: string;
}) {
	return (
		<div data-testid={testId} className={deployWizardClasses.planPrice}>
			<div className={deployWizardClasses.planPriceHeading}>
				<span className={deployWizardClasses.planPriceValue}>{presentation.primary}</span>
			</div>
			<div className={deployWizardClasses.planPriceMeta}>
				{presentation.secondary}
				{presentation.savings ? (
					<>
						{" "}
						<span className={deployWizardClasses.priceSegment} data-testid={`${testId}-savings`}>
							· {presentation.savings}
						</span>
					</>
				) : null}
			</div>
		</div>
	);
}

function ComputeResources({
	testId,
	vcpu,
	ramGb,
	diskGb,
}: {
	testId: string;
	vcpu: number;
	ramGb: number;
	diskGb: number;
}) {
	const resources = deployComputeResourceLabels(vcpu, ramGb, diskGb);
	return (
		<span className={deployWizardClasses.specs}>
			<span className={deployWizardClasses.priceSegment}>{resources[0]}</span>
			{" · "}
			<span className={deployWizardClasses.priceSegment} data-testid={testId}>
				{resources[1]}
			</span>
			{" · "}
			<span className={deployWizardClasses.priceSegment}>{resources[2]}</span>
		</span>
	);
}

export function DeployWizard() {
	const search = useRouterState({ select: (state) => state.location.searchStr });
	const channel = resolveDeployChannel(search);
	const [preinstallBundle, setPreinstallBundle] = useState(true);
	const pluginBundle = channel && preinstallBundle ? channel : null;
	const router = useRouter();
	const queryClient = useQueryClient();
	const billingClient = useBillingClient();
	const resolveDeploymentRequest = useResolveDeploymentRequest().mutateAsync;
	const checkoutAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const clearCheckoutAttempt = useCallback((requestKey: string) => {
		forgetIdempotencyAttemptByKey("subscription-checkout", requestKey);
		if (checkoutAttemptRef.current?.key === requestKey) checkoutAttemptRef.current = null;
	}, []);
	const [acceptedDeploymentRecovery, setAcceptedDeploymentRecovery] =
		useState<AcceptedDeploymentRecovery | null>(null);
	const [deploymentCommitted, setDeploymentCommitted] = useState(false);
	const acceptanceNavigatingRef = useRef(false);
	const acceptDeployment = useCallback(
		async (
			target: CheckoutReturnNavigationTarget,
			replace = false,
		): Promise<CheckoutReturnNavigationResult> => {
			setAcceptedDeploymentRecovery(null);
			if (target.kind === "deployment") setDeploymentCommitted(true);
			setSubmitting(true);
			acceptanceNavigatingRef.current = true;
			const navigation = {
				getDeployment: billingClient.getDeployment,
				navigate: (options: { href: string; replace: boolean }) => router.navigate(options),
				queryClient,
				replace,
			};
			try {
				if (target.kind === "deploy_request") {
					await navigateToAcceptedDeploymentRequest({
						...navigation,
						deployRequestId: target.deployRequestId,
						onAccepted: () => {
							setDeploymentCommitted(true);
							clearCheckoutAttempt(target.deployRequestId);
							void queryClient.invalidateQueries({
								queryKey: billingKeys.includedBasicAvailability,
							});
						},
						resolveDeploymentRequest,
					});
				} else {
					await navigateToAcceptedDeployment({
						...navigation,
						deploymentId: target.deploymentId,
					});
				}
				return true;
			} catch (error) {
				acceptanceNavigatingRef.current = false;
				const terminalOutcome = deploymentRequestTerminalOutcome(error);
				if (target.kind === "deploy_request" && terminalOutcome) {
					clearCheckoutAttempt(target.deployRequestId);
					if (terminalOutcome.kind === "open_deployment") {
						const deploymentTarget = {
							kind: "deployment",
							deploymentId: terminalOutcome.deploymentId,
						} as const;
						acceptanceNavigatingRef.current = true;
						try {
							await navigateToAcceptedDeployment({
								...navigation,
								deploymentId: deploymentTarget.deploymentId,
							});
							return true;
						} catch {
							acceptanceNavigatingRef.current = false;
							setAcceptedDeploymentRecovery({ replace, target: deploymentTarget });
						}
					} else {
						toast.error(terminalOutcome.title, {
							description: terminalOutcome.description,
						});
						if (terminalOutcome.kind === "trial_ineligible") {
							try {
								await refreshCheckoutReturnQueries(queryClient);
							} catch {
								toast.error("Couldn’t refresh trial eligibility", {
									description: "Refresh this page before starting another checkout.",
								});
							}
						}
						if (terminalOutcome.kind === "review_agents") {
							acceptanceNavigatingRef.current = true;
							try {
								await router.navigate({ href: "/agents", replace });
								return true;
							} catch {
								acceptanceNavigatingRef.current = false;
							}
						}
						setSubmitting(false);
						return "handled";
					}
				} else {
					setAcceptedDeploymentRecovery({ replace, target });
				}
				setSubmitting(false);
				return false;
			}
		},
		[
			billingClient.getDeployment,
			clearCheckoutAttempt,
			queryClient,
			resolveDeploymentRequest,
			router,
		],
	);
	const navigateCheckoutReturn = useCallback(
		(target: CheckoutReturnNavigationTarget) => acceptDeployment(target, true),
		[acceptDeployment],
	);
	useCheckoutReturnHandler({
		onCancelCopy: "You were not charged. Your agent was not deployed.",
		onNavigate: navigateCheckoutReturn,
	});
	const plans = usePlans();
	const trialOffer = useTrialOffer(pluginBundle);
	const includedBasic = useIncludedBasicAvailability();
	const reusableSubscriptions = useReusableSubscriptions(billingClient);
	const managedModelCatalog = useManagedModelCatalog();
	const aiProviders = useUserAiProviders();
	const blockingReusableSubscriptionsError = shouldBlockQueryError(
		reusableSubscriptions.error,
		reusableSubscriptions.data,
	)
		? reusableSubscriptions.error
		: null;
	const reusableSubscriptionInventory = blockingReusableSubscriptionsError
		? undefined
		: reusableSubscriptions.data;
	const blockingIncludedBasicError = shouldBlockQueryError(includedBasic.error, includedBasic.data)
		? includedBasic.error
		: null;
	const includedBasicAvailable = blockingIncludedBasicError
		? undefined
		: includedBasic.data
			? includedBasic.data.available_slots > 0
			: undefined;
	const createSubscription = useSensitiveCreateSubscription();
	const runAction = useActionLock();
	const walletCreateAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const includedCreateAttemptRef = useRef<IdempotencyAttempt | null>(null);
	const agentNameEditedRef = useRef(false);
	const [runtime, setRuntime] = useState(DEFAULT_DEPLOY_RUNTIME);
	const [agentName, setAgentName] = useState(() => runtimeDisplayName(DEFAULT_DEPLOY_RUNTIME));
	const [compute, setCompute] = useState<Compute>("basic");
	const [language, setLanguage] = useState("");
	const [timezone, setTimezone] = useState("");
	const [personaDefaults, setPersonaDefaults] = useState({ language: "", timezone: "" });
	const [timezoneOptions, setTimezoneOptions] = useState(fallbackTimezones);
	const [addProviderOpen, setAddProviderOpen] = useState(false);
	const [checkoutSession, setCheckoutSession] = useState<NativeDeployCheckout | null>(null);
	const [term, setTerm] = useState(1);
	const [submitting, setSubmitting] = useState(false);
	const [paymentMethod, setPaymentMethod] = useState<DeployPaymentMethod>("card");
	const [selectedSubscriptionSource, setSubscriptionSource] = useState<SubscriptionSource | null>(
		null,
	);
	const walletTopUp = useWalletTopUpDialog(SUBSCRIPTION_WALLET_FUNDING_ERROR_COPY);

	// Keep the first client render on the same deterministic fallback as SSR,
	// then adopt runtime IANA data and best-effort browser defaults after mount.
	useEffect(() => {
		const browserTimezoneValue = browserTimezone();
		const browserLanguageValue = browserLanguage();
		setTimezone((current) => current || browserTimezoneValue);
		setTimezoneOptions(supportedTimezones(browserTimezoneValue ? [browserTimezoneValue] : []));
		setLanguage((current) => current || browserLanguageValue);
		setPersonaDefaults({ language: browserLanguageValue, timezone: browserTimezoneValue });
	}, []);
	const tzOptions = useMemo(() => {
		return mergeTimezoneOptions(timezoneOptions, timezone ? [timezone] : []);
	}, [timezone, timezoneOptions]);

	const basicPlan = resolveBasicPlan(plans.data);
	const perfPlan = resolvePerformancePlan(plans.data);
	const basicOfferSelection = useMemo(
		() => (basicPlan ? selectExplicitOfferForTerm(basicPlan, term) : null),
		[basicPlan, term],
	);
	const subscriptionSource = resolveSubscriptionSource({
		selected: selectedSubscriptionSource,
		includedAvailable: includedBasicAvailable,
		reusableSubscriptions: reusableSubscriptionInventory,
	});
	const defaultSubscriptionSource = resolveSubscriptionSource({
		selected: null,
		includedAvailable: includedBasicAvailable,
		reusableSubscriptions: reusableSubscriptionInventory,
	});
	const perfOfferSelection = useMemo(
		() => (perfPlan ? selectOfferForTerm(perfPlan, term) : null),
		[perfPlan, term],
	);
	const perfOffer = perfOfferSelection?.offer ?? null;
	const basicOffer = basicOfferSelection?.offer ?? null;
	const basicBillingTermMonths = basicOfferSelection?.billingTermMonths ?? term;
	const perfBillingTermMonths = perfOfferSelection?.billingTermMonths ?? term;
	const basicOffers = basicPlan ? explicitPlanOffers(basicPlan) : [];
	const perfOffers = perfPlan ? planOffers(perfPlan) : [];
	const basicPricePresentation = basicOffer
		? computePricePresentation(basicOffer, basicOffers)
		: null;
	const perfPricePresentation = perfOffer ? computePricePresentation(perfOffer, perfOffers) : null;
	const paidSelection: PaidDeploySelection | null =
		subscriptionSource?.mode === "new" &&
		compute === "performance" &&
		perfPlan &&
		perfOfferSelection
			? {
					billingTermMonths: perfOfferSelection.billingTermMonths,
					computePlanSlug: COMPUTE_PERFORMANCE_SLUG,
					offer: perfOfferSelection.offer,
					plan: perfPlan,
					tierLabel: agentSurfaceCopy.performance,
				}
			: subscriptionSource?.mode === "new" &&
					compute === "basic" &&
					basicPlan &&
					basicOfferSelection
				? {
						billingTermMonths: basicOfferSelection.billingTermMonths,
						computePlanSlug: COMPUTE_BASIC_SLUG,
						offer: basicOfferSelection.offer,
						plan: basicPlan,
						tierLabel: "Basic",
					}
				: null;
	const selectedCardTrial = paidSelection
		? cardTrialPricePresentation(
				`${formatCents(paidSelection.offer.price_cents)}${billingTermSuffix(paidSelection.billingTermMonths)}`,
				paidSelection.offer.card_trial_period_days,
			)
		: null;
	// The checkout response confirms whether the trial was applied.
	const cardlessTrial = selectedCardTrial !== null && trialOffer.data?.cardless_trial === true;
	const walletBillingTerm = supportedBillingTerm(paidSelection?.billingTermMonths ?? 1);
	const walletDisabledReason = walletBillingTerm
		? null
		: "Wallet subscriptions support Monthly and Annual billing.";
	const subscriptionCreateSelection: SubscriptionCreateSelection | null =
		paidSelection && walletBillingTerm
			? {
					planSlug: paidSelection.computePlanSlug,
					billingTermMonths: walletBillingTerm,
					fundingSource: paymentMethod === "wallet" ? "wallet" : "stripe",
				}
			: null;
	const selectedReusableSubscription =
		subscriptionSource?.mode === "existing"
			? (reusableSubscriptionInventory?.find(
					(subscription) => subscription.subscription_id === subscriptionSource.subscriptionId,
				) ?? null)
			: null;
	const wallet = useWalletSnapshot({
		enabled: subscriptionSource?.mode === "new" && paymentMethod === "wallet",
	});
	const subscriptionCreateQuote = useSubscriptionCreateQuote(subscriptionCreateSelection, {
		enabled: subscriptionSource?.mode === "new" && paymentMethod === "wallet" && !submitting,
	});
	const lastSuccessfulSubscriptionQuote = subscriptionCreateQuote.data ?? null;
	const visibleSubscriptionQuoteError =
		submitting || lastSuccessfulSubscriptionQuote ? null : subscriptionCreateQuote.error;
	const visibleSubscriptionQuoteFetching = !submitting && subscriptionCreateQuote.isFetching;
	const walletDebit = lastSuccessfulSubscriptionQuote?.walletDebit ?? null;
	const walletShortfallUsd = walletDebitShortfallUsd(walletDebit);
	const walletInsufficient = walletShortfallUsd !== null;
	const walletQuoteState =
		(!wallet.data && wallet.error) || visibleSubscriptionQuoteError
			? "error"
			: walletDebit
				? "ready"
				: "loading";
	const savedProviderList = usableProviders(aiProviders.data ?? []);
	const availabilityContext = { runtime, environmentId: null };
	const providerList = usableProviders(savedProviderList, availabilityContext);
	const managedModels = managedModelCatalog.data?.models ?? [];
	const managedModelCatalogResolved = managedModelCatalog.data !== undefined;
	const plansResolved = plans.data !== undefined;
	const {
		draft: aiBindingDraft,
		managedPrimaryModelReady,
		setPrimaryModel,
		selectCreatedProvider: selectCreatedAiProvider,
		selectProvider: selectAiProviderChoice,
		setBindingMode: setAiAccessMode,
	} = useAiProviderBindingDraft({
		initialDraft: {
			bindingMode: DEFAULT_DEPLOY_AI_ACCESS_MODE,
			primaryProviderChoice: DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
			primaryModel: DEFAULT_DEPLOY_PRIMARY_MODEL,
		},
		managedCatalogReady: managedModelCatalogResolved,
		managedModels,
		operationMode: "create",
		providers: providerList,
	});
	const { bindingMode: aiAccessMode, primaryModel, primaryProviderChoice } = aiBindingDraft;
	const managedProviderSelected =
		aiAccessMode === "configured" && primaryProviderChoice === MANAGED_AI_CHOICE;
	const managedModelsNeedRetry =
		managedProviderSelected &&
		managedModels.length === 0 &&
		(Boolean(managedModelCatalog.error) || managedModelCatalogResolved);
	const managedModelsLoading =
		managedProviderSelected && managedModels.length === 0 && !managedModelsNeedRetry;
	const computePlanReady =
		compute === "performance"
			? !!perfPlan && !!perfOfferSelection
			: !!basicPlan && !!basicOfferSelection;
	const trimmedAgentName = agentName.trim();
	const nameLimitReached = agentName.length >= DEPLOY_AGENT_NAME_MAX_LENGTH;
	const showNameCount = agentName.length >= DEPLOY_AGENT_NAME_MAX_LENGTH - 10;
	const personaIssues = validateHostedDeployPersona({
		agentName: trimmedAgentName,
		language,
		timezone,
	});
	const nameError = personaIssues.find((issue) => issue.field === "agentName")?.message ?? null;
	const personaError = personaIssues[0]?.message ?? null;
	const nameDescriptionIds = nameError
		? showNameCount
			? "agent-name-error agent-name-count"
			: "agent-name-error"
		: showNameCount
			? "agent-name-count"
			: undefined;
	const submitBlockingReason = (() => {
		if (submitting) return null;
		if (personaError) return personaError;
		if (!subscriptionSource) return deployFormCopy.chooseSource;
		if (subscriptionSource.mode === "included") {
			if (includedBasicAvailable === undefined) {
				return blockingIncludedBasicError
					? "Retry the included Basic availability check above."
					: "Checking included Basic availability.";
			}
			if (!includedBasicAvailable) return "Included Basic is unavailable.";
		} else {
			if (reusableSubscriptions.isFetching) return "Checking reusable subscriptions.";
			if (blockingReusableSubscriptionsError || reusableSubscriptionInventory === undefined) {
				return "Retry loading reusable subscriptions above.";
			}
			if (subscriptionSource.mode === "existing" && !selectedReusableSubscription) {
				return "Choose an available reusable subscription.";
			}
			if (subscriptionSource.mode === "new") {
				if (!plansResolved) return "Waiting for compute plans.";
				if (!computePlanReady) return deployFormCopy.choosePlan;
			}
		}
		if (!managedPrimaryModelReady) {
			if (managedModelsNeedRetry) return "Retry loading Clawdi AI models above.";
			if (managedModelsLoading) return "Loading Clawdi AI models.";
			return "Choose an available primary model.";
		}
		if (subscriptionSource.mode === "new" && paidSelection && paymentMethod === "wallet") {
			if (!wallet.data) {
				return wallet.error ? deployFormCopy.walletRetry : deployFormCopy.walletLoading;
			}
			if (visibleSubscriptionQuoteError) return deployFormCopy.walletQuoteRetry;
			if (visibleSubscriptionQuoteFetching && !walletDebit)
				return deployFormCopy.walletQuoteRefreshing;
			if (!walletDebit) return deployFormCopy.walletQuoteWaiting;
			if (walletInsufficient) return deployFormCopy.walletTopUpRequired;
		}
		return null;
	})();
	const canSubmit =
		!submitting && acceptedDeploymentRecovery === null && submitBlockingReason === null;

	function selectCreatedProvider(providerId: string) {
		selectCreatedAiProvider(providerId);
	}

	function selectRuntime(nextRuntime: HostedRuntime) {
		setRuntime(nextRuntime);
		setAgentName((currentName) =>
			deployAgentNameAfterRuntimeChange({
				currentName,
				hasBeenEdited: agentNameEditedRef.current,
				runtime: nextRuntime,
			}),
		);
	}

	useEffect(() => {
		if (
			subscriptionSource?.mode !== "new" ||
			compute !== "performance" ||
			!plansResolved ||
			perfPlan
		) {
			return;
		}
		setCompute("basic");
	}, [compute, perfPlan, plansResolved, subscriptionSource?.mode]);

	useEffect(() => {
		const selectedOffer = compute === "performance" ? perfOfferSelection : basicOfferSelection;
		if (!selectedOffer || term === selectedOffer.billingTermMonths) {
			return;
		}
		setTerm(selectedOffer.billingTermMonths);
	}, [basicOfferSelection, compute, perfOfferSelection, term]);

	useEffect(() => {
		if (subscriptionSource?.mode === "new" && paymentMethod === "wallet" && walletDisabledReason) {
			setPaymentMethod("card");
		}
	}, [paymentMethod, subscriptionSource?.mode, walletDisabledReason]);

	function setComputeTier(next: Compute) {
		setCompute(next);
	}

	async function retryWalletQuote() {
		try {
			if (!wallet.data) {
				const walletResult = await wallet.refetch();
				if (walletResult.error) throw walletResult.error;
			}
			const quoteResult = await subscriptionCreateQuote.refetch();
			if (quoteResult.error) throw quoteResult.error;
		} catch (error) {
			toast.error("Couldn't refresh wallet quote", {
				description: normalizeBillingError(error),
			});
		}
	}

	function aiDeployFields(): DeployAiFields | null {
		try {
			return buildAiBindingFields(aiBindingDraft, {
				managedModels,
				mode: "create",
				providers: providerList,
			});
		} catch (error) {
			const copy = aiBindingBuildErrorCopy(error, "create");
			toast.error(copy.title, copy.description ? { description: copy.description } : undefined);
			return null;
		}
	}

	function showDeploySubmissionError(error: unknown, options: { firstSend?: boolean } = {}) {
		const presentation = deploySubmissionErrorPresentation(
			error,
			subscriptionSource?.mode === "existing"
				? "subscription_assignment"
				: paidSelection
					? paymentMethod === "wallet"
						? "wallet_creation"
						: "card_checkout"
					: "included_creation",
			options,
		);
		toast.error(presentation.title, {
			id: "deploy-submit-error",
			description: presentation.description,
			action: {
				label: "Retry",
				onClick: () => {
					if (canSubmit) void runAction(onDeploy);
				},
			},
		});
	}

	function buildDeployRequest(
		aiFields: DeployAiFields,
		computePlanSlug: ComputePlanSlug,
	): DeployRequest {
		return buildHostedDeployRequest({
			computePlanSlug,
			runtime,
			persona: {
				agentName,
				language,
				timezone,
			},
			aiFields,
			pluginBundle,
		});
	}

	function redirectTo(url: string | null | undefined): boolean {
		if (url) {
			window.location.href = url;
			return true;
		}
		return false;
	}

	async function handleCheckoutComplete(requestKey: string) {
		setCheckoutSession(null);
		await acceptDeployment({ kind: "deploy_request", deployRequestId: requestKey }, true);
	}

	function handleCheckoutExpired(requestKey: string) {
		setCheckoutSession(null);
		clearCheckoutAttempt(requestKey);
		toast.error("Checkout expired", {
			description: "This secure checkout can no longer be used. Start a new checkout to try again.",
		});
	}

	async function handleReusableSubscriptionUnavailable(error: unknown): Promise<boolean> {
		if (!isReusableSubscriptionUnavailableError(error)) return false;
		for (const [prefix, attempt] of [
			["subscription-checkout", checkoutAttemptRef.current],
			["subscription-wallet-deploy", walletCreateAttemptRef.current],
		] as const) {
			if (attempt) forgetIdempotencyAttempt(prefix, attempt.fingerprint);
		}
		checkoutAttemptRef.current = null;
		walletCreateAttemptRef.current = null;
		setSubscriptionSource(null);
		await queryClient.invalidateQueries({
			queryKey: billingKeys.reusableSubscriptions,
			refetchType: "none",
		});
		await reusableSubscriptions.refetch();
		toast.error("Subscription no longer available", {
			description: "Choose a current reusable subscription or start a new one.",
		});
		return true;
	}

	async function onDeploy() {
		if (!canSubmit || !subscriptionSource) return;
		setSubmitting(true);
		// True only while this Wallet attempt's key was minted for this send, i.e. never sent before.
		let walletFirstSend = false;
		try {
			const aiFields = aiDeployFields();
			if (!aiFields) return;
			if (subscriptionSource.mode === "existing") {
				if (!selectedReusableSubscription) return;
				const selection = existingSubscriptionCreateSelection(selectedReusableSubscription);
				if (!selection) return;
				const subscriptionSelection = {
					mode: "existing",
					subscription_id: selectedReusableSubscription.subscription_id,
				} as const;
				const target = {
					kind: "new_deployment",
					deployConfig: buildDeployRequest(aiFields, selection.planSlug),
				} as const;
				const fingerprint = idempotencyFingerprint({
					selection,
					subscriptionSelection,
					target,
				});
				checkoutAttemptRef.current = idempotencyAttemptFor(
					checkoutAttemptRef.current,
					"subscription-checkout",
					fingerprint,
					newIdempotencyKey,
				);
				const outcome = await createSubscription.execute({
					selection,
					subscriptionSelection,
					target,
					uiMode: CHECKOUT_ELEMENTS_UI_MODE,
					idempotencyKey: checkoutAttemptRef.current.key,
					quote: null,
				});
				if (outcome.flowType !== "subscription_activation") {
					throw new Error("Existing subscription assignment unexpectedly returned checkout.");
				}
				forgetIdempotencyAttempt("subscription-checkout", fingerprint);
				checkoutAttemptRef.current = null;
				await acceptDeployment(outcome.target);
				return;
			}
			if (subscriptionSource.mode === "new" && paidSelection) {
				const deployConfig = buildDeployRequest(aiFields, paidSelection.computePlanSlug);
				const billingTermMonths = supportedBillingTerm(paidSelection.billingTermMonths);
				if (!billingTermMonths) {
					toast.error("Billing term unavailable", {
						description: "Choose Monthly or Annual billing before deploying.",
					});
					return;
				}
				const selection: SubscriptionCreateSelection = {
					planSlug: paidSelection.computePlanSlug,
					billingTermMonths,
					fundingSource: paymentMethod === "wallet" ? "wallet" : "stripe",
				};
				const subscriptionSelection = { mode: "new" } as const;
				const cardCheckoutUiMode = checkoutUiModeForPublishableKey(env.VITE_STRIPE_PUBLISHABLE_KEY);
				const target = { kind: "new_deployment", deployConfig } as const;
				if (paymentMethod === "wallet") {
					const fingerprint = idempotencyFingerprint({
						selection,
						subscriptionSelection,
						target,
					});
					const attempt = idempotencyAttemptFor(
						walletCreateAttemptRef.current,
						"subscription-wallet-deploy",
						fingerprint,
						(prefix) => {
							walletFirstSend = true;
							return newIdempotencyKey(prefix);
						},
					);
					walletCreateAttemptRef.current = attempt;
					const outcome = await createSubscription
						.execute({
							selection,
							subscriptionSelection,
							target,
							uiMode: CHECKOUT_ELEMENTS_UI_MODE,
							idempotencyKey: attempt.key,
							quote: lastSuccessfulSubscriptionQuote,
						})
						.catch((error: unknown) => {
							if (isIdempotencyKeyReusedError(error)) {
								forgetIdempotencyAttempt("subscription-wallet-deploy", fingerprint);
								walletCreateAttemptRef.current = null;
							}
							throw error;
						});
					if (outcome.flowType !== "subscription_activation") {
						throw new Error(
							"Wallet payment couldn't be confirmed. Review the payment method and try again.",
						);
					}
					forgetIdempotencyAttempt("subscription-wallet-deploy", fingerprint);
					walletCreateAttemptRef.current = null;
					await acceptDeployment(outcome.target);
					return;
				}
				const checkoutFingerprint = idempotencyFingerprint({
					selection,
					subscriptionSelection,
					target,
				});
				checkoutAttemptRef.current = idempotencyAttemptFor(
					checkoutAttemptRef.current,
					"subscription-checkout",
					checkoutFingerprint,
					newIdempotencyKey,
				);
				const execute = (attempt: IdempotencyAttempt) =>
					createSubscription.execute({
						selection,
						subscriptionSelection,
						target,
						uiMode: cardCheckoutUiMode,
						idempotencyKey: attempt.key,
						quote: lastSuccessfulSubscriptionQuote,
					});
				const outcome = await execute(checkoutAttemptRef.current).catch((error: unknown) => {
					if (isIdempotencyKeyReusedError(error)) {
						forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
						checkoutAttemptRef.current = null;
						throw error;
					}
					if (billingErrorDetail(error)?.code !== "checkout_attempt_expired") throw error;
					forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
					checkoutAttemptRef.current = idempotencyAttemptFor(
						null,
						"subscription-checkout",
						checkoutFingerprint,
						newIdempotencyKey,
					);
					// Only this first failure is retried; a second failure reaches the outer handler.
					return execute(checkoutAttemptRef.current);
				});
				if (outcome.flowType === "subscription_activation") {
					forgetIdempotencyAttempt("subscription-checkout", checkoutFingerprint);
					checkoutAttemptRef.current = null;
					await acceptDeployment(outcome.target);
					return;
				}
				const result = outcome.checkout;
				const clientSecret = checkoutSessionClientSecret(result);
				if (cardCheckoutUiMode === CHECKOUT_ELEMENTS_UI_MODE && clientSecret) {
					setCheckoutSession({
						cardlessTrial:
							Boolean(result.trial_period_days) && trialOffer.data?.cardless_trial === true,
						clientSecret,
						requestKey: checkoutAttemptRef.current.key,
						summary: computeCheckoutSummary({
							offer: paidSelection.offer,
							termMonths: paidSelection.billingTermMonths,
							tierLabel: paidSelection.tierLabel,
							trialDays: result.trial_period_days ?? null,
						}),
						tierLabel: paidSelection.tierLabel,
					});
					return;
				}
				if (redirectTo(checkoutRedirectUrl(result))) return;
				throw new Error(
					"Secure checkout couldn't be opened. Review the payment method and try again.",
				);
			}
			if (subscriptionSource.mode !== "included") return;
			const deployConfig = buildDeployRequest(aiFields, COMPUTE_BASIC_SLUG);
			const fingerprint = idempotencyFingerprint(deployConfig);
			const attempt = idempotencyAttemptFor(
				includedCreateAttemptRef.current,
				"deployment-create",
				fingerprint,
				newIdempotencyKey,
			);
			includedCreateAttemptRef.current = attempt;
			const created = await billingClient
				.createDeployment(deployConfig, attempt.key)
				.catch((error: unknown) => {
					if (isIdempotencyKeyReusedError(error)) {
						forgetIdempotencyAttempt("deployment-create", fingerprint);
						includedCreateAttemptRef.current = null;
					}
					throw error;
				});
			forgetIdempotencyAttempt("deployment-create", fingerprint);
			includedCreateAttemptRef.current = null;
			await acceptDeployment({ kind: "deployment", deploymentId: created.deploymentId });
		} catch (e) {
			if (await handleReusableSubscriptionUnavailable(e)) return;
			if (subscriptionSource.mode === "new" && paymentMethod === "wallet") {
				void subscriptionCreateQuote.refetch();
				if (walletTopUp.handleFundingError(e)) return;
			}
			showDeploySubmissionError(e, { firstSend: walletFirstSend });
		} finally {
			setSubmitting(false);
		}
	}

	const deployLabel =
		subscriptionSource?.mode === "existing"
			? "Deploy"
			: paidSelection
				? paymentMethod === "wallet"
					? walletInsufficient
						? deployFormCopy.topUpWallet
						: deployFormCopy.payAndDeploy
					: "Continue"
				: "Deploy";
	const primaryProvider = providerList.find(
		(provider) => provider.provider_id === primaryProviderChoice,
	);
	const primaryProviderLabel =
		primaryProviderChoice === MANAGED_AI_CHOICE
			? MANAGED_PROVIDER_LABEL
			: providerDisplayLabel(primaryProvider ?? primaryProviderChoice);
	const aiSummary =
		aiAccessMode === "unmanaged"
			? authCardLabel("unmanaged")
			: [
					primaryProviderLabel,
					primaryModel
						? modelDisplayName(
								primaryModel,
								modelOptionsForProvider(primaryProviderChoice, providerList, managedModels),
							)
						: null,
				]
					.filter(Boolean)
					.join(" · ");
	const runtimeSummary = runtimeDisplayName(runtime);
	const deployAmount: DeployAmountPresentation | null =
		subscriptionSource?.mode === "included"
			? { amount: "Free", caption: null, detail: null }
			: selectedReusableSubscription
				? { amount: "$0 due now", caption: null, detail: null }
				: paidSelection
					? paymentMethod === "wallet"
						? walletDeployAmountPresentation({
								billingTermMonths: paidSelection.billingTermMonths,
								state: walletQuoteState,
								tax: quoteTaxSummary(lastSuccessfulSubscriptionQuote?.serverQuote),
								walletDebit,
							})
						: cardlessTrial && selectedCardTrial
							? { amount: selectedCardTrial.label, caption: "No card required", detail: null }
							: cardDeployAmountPresentation(paidSelection.offer)
					: null;
	const walletTopUpAction =
		paidSelection !== null && paymentMethod === "wallet" && walletInsufficient;
	const acceptedDeploymentHydrationFailed = acceptedDeploymentRecovery !== null;
	const primaryActionDisabled = acceptedDeploymentHydrationFailed
		? submitting
		: walletTopUpAction
			? submitting || !wallet.data
			: !canSubmit;
	const amountExplainsBlocking =
		paidSelection !== null &&
		paymentMethod === "wallet" &&
		(walletQuoteState !== "ready" || walletInsufficient);
	const visibleSubmitBlockingReason = amountExplainsBlocking ? null : submitBlockingReason;
	const selectedComputeLabel = selectedReusableSubscription
		? selectedReusableSubscription.plan_slug === COMPUTE_PERFORMANCE_SLUG
			? agentSurfaceCopy.performance
			: "Basic"
		: subscriptionSource?.mode === "included"
			? "Basic"
			: compute === "performance"
				? agentSurfaceCopy.performance
				: "Basic";
	const summaryLine = deployConfigurationSummary(runtimeSummary, aiSummary, selectedComputeLabel);

	const plansLoadError =
		(shouldBlockQueryError(plans.error, plans.data) ? plans.error : null) ??
		(plansResolved && !basicPlan && !perfPlan
			? new Error("The billing service returned no compute plans. Try loading plans again.")
			: null);

	const defaultPrimaryModel =
		DEFAULT_DEPLOY_PRIMARY_MODEL ||
		firstModelForProvider(DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE, providerList, managedModels);
	const defaultBillingTerm = basicPlan
		? (selectExplicitOfferForTerm(basicPlan, 1)?.billingTermMonths ?? 1)
		: 1;
	const effectiveBillingTerm =
		(compute === "performance" ? perfOfferSelection : basicOfferSelection)?.billingTermMonths ??
		term;
	const deployBaseline: DeployWizardDirtyState = {
		runtime: DEFAULT_DEPLOY_RUNTIME,
		agentName: runtimeDisplayName(DEFAULT_DEPLOY_RUNTIME),
		compute: "basic",
		language: personaDefaults.language,
		timezone: personaDefaults.timezone,
		term: defaultBillingTerm,
		paymentMethod: "card",
		subscriptionSource: defaultSubscriptionSource,
		aiBindingDraft: {
			bindingMode: DEFAULT_DEPLOY_AI_ACCESS_MODE,
			primaryProviderChoice: DEFAULT_DEPLOY_PRIMARY_PROVIDER_CHOICE,
			primaryModel: defaultPrimaryModel,
		},
		checkoutOpen: false,
		preinstallBundle: true,
	};
	const deployDirty = deployWizardDraftIsDirty(
		{
			runtime,
			agentName,
			compute,
			language,
			timezone,
			term: effectiveBillingTerm,
			paymentMethod,
			subscriptionSource,
			aiBindingDraft,
			checkoutOpen: checkoutSession !== null,
			preinstallBundle: channel ? preinstallBundle : true,
		},
		deployBaseline,
		deploymentCommitted,
	);

	return (
		<div data-hosted="true" data-v2="true" className={DEPLOY_PAGE_CLASS}>
			{/* Guard only while idle: a submission in flight continues server-side
			    (checkout-return recovers it), and the acceptance navigation is the
			    wizard's own exit, not an abandonment. */}
			<UnsavedNavigationGuard
				dirty={deployDirty && !submitting && !acceptanceNavigatingRef.current}
				busy={false}
			/>
			<form
				className={deployWizardClasses.form}
				onSubmit={(event) => {
					event.preventDefault();
					if (canSubmit) void runAction(onDeploy);
				}}
			>
				<PageHeader title={agentSurfaceCopy.deployAnAgent} />
				<SettingsSection title={agentSurfaceCopy.agentSoftware}>
					<div className={ENTITY_CHOICE_GRID_CLASS}>
						<EntityChoiceCard
							selected={runtime === "hermes"}
							onClick={() => selectRuntime("hermes")}
							icon={
								<EntityIcon kind="framework" id="hermes" label={runtimeDisplayName("hermes")} />
							}
							title={runtimeDisplayName("hermes")}
							description={runtimeBlurb("hermes")}
							badge={<Badge variant="secondary">{agentSurfaceCopy.recommended}</Badge>}
						/>
						<EntityChoiceCard
							selected={runtime === "openclaw"}
							onClick={() => selectRuntime("openclaw")}
							icon={
								<EntityIcon kind="framework" id="openclaw" label={runtimeDisplayName("openclaw")} />
							}
							title={runtimeDisplayName("openclaw")}
							description={runtimeBlurb("openclaw")}
						/>
					</div>
				</SettingsSection>

				{channel ? (
					<SettingsSection title={DEPLOY_CHANNEL_COPY.preinstalledPlugins}>
						<div className={ENTITY_CHOICE_GRID_CLASS}>
							<EntityChoiceCard
								selected={preinstallBundle}
								onClick={() => setPreinstallBundle((selected) => !selected)}
								disabled={submitting}
								icon={
									<IconChip tint="bg-muted text-muted-foreground">
										<Package />
									</IconChip>
								}
								title={DEPLOY_CHANNEL_COPY.suiBundleTitle}
								description={DEPLOY_CHANNEL_COPY.suiBundleDescription}
							/>
						</div>
					</SettingsSection>
				) : null}
				<SettingsSection title={agentSurfaceCopy.aIProviders2}>
					<div className={deployWizardClasses.providerChoices}>
						<div className={ENTITY_CHOICE_GRID_CLASS} data-testid="provider-choice-grid">
							<EntityChoiceCard
								selected={managedProviderSelected}
								onClick={() => selectAiProviderChoice(MANAGED_AI_CHOICE)}
								icon={<ProviderIcon provider={MANAGED_PROVIDER_ID} />}
								title={MANAGED_PROVIDER_LABEL}
								description={agentSurfaceCopy.noSetupRequiredUsageDrawsFromYour}
								badge={<Badge variant="secondary">{agentSurfaceCopy.recommended}</Badge>}
							/>
							<EntityChoiceCard
								selected={aiAccessMode === "unmanaged"}
								onClick={() => setAiAccessMode("unmanaged")}
								icon={
									<IconChip tint="bg-muted text-muted-foreground">
										<Settings2 />
									</IconChip>
								}
								title={authCardLabel("unmanaged")}
								description={agentSurfaceCopy.deployFirstThenConfigureModelAccessInside}
							/>
							{aiProviders.isLoading ? (
								<Skeleton className={deployWizardClasses.providerSkeleton} />
							) : shouldBlockQueryError(aiProviders.error, aiProviders.data) ? (
								<div className={deployWizardClasses.providerError}>
									<ApiErrorPanel
										title="Couldn't load providers"
										error={aiProviders.error}
										onRetry={() => aiProviders.refetch()}
										normalizer={aiProviderErrorNormalizer}
									/>
								</div>
							) : null}
							{savedProviderList.map((provider) => {
								const issue = providerAvailabilityIssue(provider, availabilityContext);
								return (
									<EntityChoiceCard
										key={provider.provider_id}
										selected={
											!issue &&
											aiAccessMode === "configured" &&
											primaryProviderChoice === provider.provider_id
										}
										onClick={() => selectAiProviderChoice(provider.provider_id)}
										disabled={Boolean(issue)}
										icon={<ProviderIcon provider={provider} />}
										title={providerDisplayLabel(provider)}
										description={issue?.message ?? providerCatalogDescription(provider)}
										badge={
											issue ? (
												<Badge variant="secondary">{agentSurfaceCopy.unavailable}</Badge>
											) : (
												<AuthBadge auth={provider.auth} />
											)
										}
									/>
								);
							})}
							<EntityAddCard
								title="Add a provider"
								description="Connect OpenAI, Anthropic, or another endpoint."
								onClick={() => setAddProviderOpen(true)}
							/>
						</div>
						{aiAccessMode !== "unmanaged" ? (
							<ManagedModelPicker
								idPrefix="deploy"
								primaryModel={primaryModel}
								onPrimaryModelChange={setPrimaryModel}
								managedModels={managedModels}
								loading={managedModels.length === 0 && managedModelCatalog.isFetching}
								error={managedModelCatalog.error}
								errorNormalizer={billingErrorNormalizer}
								onRetry={() => void managedModelCatalog.refetch()}
								providerChoice={primaryProviderChoice}
							/>
						) : null}
					</div>
				</SettingsSection>

				<SettingsSection title={agentSurfaceCopy.compute}>
					<div className={deployWizardClasses.compute}>
						<SubscriptionSourcePicker
							value={subscriptionSource}
							onChange={setSubscriptionSource}
							showIncluded={includedBasicAvailable === true}
							reusableSubscriptions={reusableSubscriptionInventory ?? []}
							isLoading={reusableSubscriptions.isFetching || includedBasic.isFetching}
							error={blockingReusableSubscriptionsError}
							onRetry={() => void reusableSubscriptions.refetch()}
							disabled={submitting}
						/>
						{blockingIncludedBasicError ? (
							<ApiErrorPanel
								normalizer={billingErrorNormalizer}
								error={blockingIncludedBasicError}
								onRetry={() => void includedBasic.refetch()}
								title="Couldn't check included Basic availability"
							/>
						) : null}
						{subscriptionSource?.mode === "new" && plansLoadError ? (
							<ApiErrorPanel
								normalizer={billingErrorNormalizer}
								error={plansLoadError}
								onRetry={() => void plans.refetch()}
								title="Couldn't load compute plans"
							/>
						) : subscriptionSource?.mode === "new" && plans.isLoading ? (
							<p className={deployWizardClasses.loadingPlans} role="status">
								<Spinner className={deployWizardClasses.actionIcon} /> Loading compute plans…
							</p>
						) : null}
						{subscriptionSource?.mode === "new" &&
						paidSelection &&
						(compute === "performance" ? perfOffers : basicOffers).length > 1 ? (
							<div className={deployWizardClasses.billingTerm}>
								<span className={deployWizardClasses.fieldLabel}>{deployFormCopy.billingTerm}</span>
								<TermSwitcher
									offers={compute === "performance" ? perfOffers : basicOffers}
									value={compute === "performance" ? perfBillingTermMonths : basicBillingTermMonths}
									onChange={setTerm}
								/>
							</div>
						) : null}
						{subscriptionSource?.mode === "new" && !plansLoadError && !plans.isLoading ? (
							<>
								<div className={ENTITY_CHOICE_GRID_CLASS}>
									<EntityChoiceCard
										selected={compute === "basic"}
										onClick={
											basicPlan && basicOfferSelection ? () => setComputeTier("basic") : undefined
										}
										icon={
											<IconChip size="sm" tint="bg-identity-3-bg text-identity-3-fg">
												<Cpu />
											</IconChip>
										}
										title="Basic"
										description={
											basicPlan ? (
												<ComputeResources
													testId="basic-ram-resource"
													vcpu={basicPlan.vcpu}
													ramGb={basicPlan.ram_gb}
													diskGb={basicPlan.disk_size}
												/>
											) : (
												<span className={deployWizardClasses.specs}>Basic plan unavailable</span>
											)
										}
										detailsPlacement="trailing"
										details={
											basicPricePresentation ? (
												<ComputePriceBlock
													testId="basic-compute-price"
													presentation={basicPricePresentation}
												/>
											) : null
										}
										badge={
											basicPricePresentation ? null : <Badge>{agentSurfaceCopy.unavailable}</Badge>
										}
										disabled={!basicPlan || !basicOfferSelection}
										className={deployWizardClasses.computeChoice}
									/>
									<EntityChoiceCard
										selected={compute === "performance"}
										onClick={
											perfPlan && perfOfferSelection
												? () => setComputeTier("performance")
												: undefined
										}
										icon={
											<IconChip size="sm" tint={deployWizardClasses.performanceTint}>
												<Zap />
											</IconChip>
										}
										title={agentSurfaceCopy.performance}
										description={
											perfPlan ? (
												<ComputeResources
													testId="performance-ram-resource"
													vcpu={perfPlan.vcpu}
													ramGb={perfPlan.ram_gb}
													diskGb={perfPlan.disk_size}
												/>
											) : (
												<span className={deployWizardClasses.specs}>
													Performance plan unavailable
												</span>
											)
										}
										detailsPlacement="trailing"
										details={
											perfPricePresentation ? (
												<ComputePriceBlock
													testId="performance-compute-price"
													presentation={perfPricePresentation}
												/>
											) : null
										}
										badge={
											perfPricePresentation ? null : <Badge>{agentSurfaceCopy.unavailable}</Badge>
										}
										disabled={!perfPlan || !perfOfferSelection}
										className={deployWizardClasses.computeChoice}
									/>
								</div>
								{basicPricePresentation || perfPricePresentation ? (
									<p className={deployWizardClasses.taxNote}>{PRICES_EXCLUDE_TAX_COPY}</p>
								) : null}
								{paidSelection ? (
									<div className={deployWizardClasses.paymentMethods}>
										<div className={deployWizardClasses.fieldTitle}>
											{deployFormCopy.paymentMethod}
										</div>
										<div className={ENTITY_CHOICE_GRID_CLASS}>
											<EntityChoiceCard
												selected={paymentMethod === "card"}
												onClick={() => setPaymentMethod("card")}
												icon={
													<IconChip tint="bg-muted text-muted-foreground">
														<CreditCard />
													</IconChip>
												}
												title={cardlessTrial ? deployFormCopy.trialTitle : deployFormCopy.cardTitle}
												description={
													cardlessTrial
														? deployFormCopy.trialDescription
														: deployFormCopy.cardDescription
												}
												badge={
													selectedCardTrial ? (
														<Badge variant="secondary">{selectedCardTrial.label}</Badge>
													) : null
												}
											/>
											<EntityChoiceCard
												selected={paymentMethod === "wallet"}
												onClick={
													walletDisabledReason ? undefined : () => setPaymentMethod("wallet")
												}
												icon={
													<IconChip tint="bg-identity-6-bg text-identity-6-fg">
														<WalletCards />
													</IconChip>
												}
												title={deployFormCopy.walletTitle}
												description={walletDisabledReason ?? deployFormCopy.walletDescription}
												disabled={walletDisabledReason !== null}
											/>
										</div>
									</div>
								) : null}
								{compute === "basic" && basicPlan && !basicOfferSelection ? (
									<p className={deployWizardClasses.error} role="alert">
										Paid Basic checkout isn’t available. Retry plans or choose Performance.
									</p>
								) : null}
							</>
						) : null}
						{subscriptionSource?.mode === "new" &&
						compute === "performance" &&
						perfPlan &&
						!perfOfferSelection ? (
							<p className={deployWizardClasses.error} role="alert">
								Performance pricing isn’t available. Retry plans before deploying.
							</p>
						) : null}
					</div>
				</SettingsSection>
				<div className={deployWizardClasses.personalizeSection}>
					<SettingsSection title={agentSurfaceCopy.personalize}>
						<div className={deployWizardClasses.personalize}>
							<div className={deployWizardClasses.nameField}>
								<Label htmlFor="agent-name">{deployFormCopy.name}</Label>
								<Input
									id="agent-name"
									value={agentName}
									maxLength={DEPLOY_AGENT_NAME_MAX_LENGTH}
									required
									aria-invalid={nameError ? true : undefined}
									aria-describedby={nameDescriptionIds}
									onChange={(event) => {
										agentNameEditedRef.current = true;
										setAgentName(event.target.value);
									}}
									onBlur={() => setAgentName((name) => name.trim())}
								/>
								{nameError ? (
									<p id="agent-name-error" className={deployWizardClasses.error} role="alert">
										{nameError}
									</p>
								) : null}
								{showNameCount ? (
									<p
										id="agent-name-count"
										className={cn(
											"text-xs",
											nameLimitReached
												? "font-medium text-warning-muted-foreground"
												: "text-muted-foreground",
										)}
									>
										{`${agentName.length} / ${DEPLOY_AGENT_NAME_MAX_LENGTH} characters${
											nameLimitReached ? " — limit reached." : ""
										}`}
									</p>
								) : null}
								{nameLimitReached ? (
									<span
										className={deployWizardClasses.screenReaderOnly}
										role="status"
										aria-live="polite"
									>
										{`Name limit reached. You can enter up to ${DEPLOY_AGENT_NAME_MAX_LENGTH} characters.`}
									</span>
								) : null}
							</div>
							<div className={deployWizardClasses.languageField}>
								<Label htmlFor="agent-language">{deployFormCopy.language}</Label>
								<Select
									items={LANGUAGE_SELECT_ITEMS}
									value={language || "default"}
									onValueChange={(v) => {
										setLanguage(v === null || v === "default" ? "" : v);
									}}
								>
									<SelectTrigger id="agent-language" type="button">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectGroup>
											<SelectItem value="default">{agentSurfaceCopy.default}</SelectItem>
											{LANGUAGE_OPTIONS.map((l) => (
												<SelectItem key={l.code} value={l.code}>
													{l.label}
												</SelectItem>
											))}
										</SelectGroup>
									</SelectContent>
								</Select>
							</div>
							{tzOptions.length > 0 ? (
								<div className={deployWizardClasses.timezoneField}>
									<Label htmlFor="agent-timezone">{deployFormCopy.timezone}</Label>
									<TimezoneCombobox
										id="agent-timezone"
										value={timezone}
										onValueChange={setTimezone}
										options={tzOptions}
									/>
								</div>
							) : null}
						</div>
					</SettingsSection>
				</div>

				{/* Sticky action bar */}
				<div data-testid="deploy-action-bar" className={deployWizardClasses.actionBar}>
					{acceptedDeploymentHydrationFailed ? (
						<Alert
							data-testid="accepted-deployment-hydration-error"
							variant="destructive"
							className={deployWizardClasses.hydrationError}
						>
							<TriangleAlert />
							<AlertTitle>Agent couldn’t be opened</AlertTitle>
							<AlertDescription>
								{acceptedDeploymentRecovery?.target.kind === "deploy_request"
									? "Retrying resumes this setup and opens the agent. It won't create or charge for another one."
									: "Retrying loads the deployed agent without creating another one."}
							</AlertDescription>
						</Alert>
					) : null}
					<div className={deployWizardClasses.actionBarContent}>
						<div
							data-testid="deploy-configuration-summary"
							className={deployWizardClasses.configurationSummary}
						>
							{summaryLine}
						</div>
						<div className={deployWizardClasses.checkout}>
							{deployAmount ? (
								<div
									data-testid="deploy-amount"
									className={deployWizardClasses.amount}
									aria-live="polite"
								>
									<div className={deployWizardClasses.amountHeading}>
										<span className={deployWizardClasses.amountValue}>{deployAmount.amount}</span>
										{paymentMethod === "wallet" && walletQuoteState === "error" ? (
											<Button
												type="button"
												variant="link"
												size="sm"
												className={deployWizardClasses.refreshQuote}
												disabled={
													(wallet.isFetching && wallet.data === undefined) ||
													subscriptionCreateQuote.isFetching
												}
												onClick={() => void retryWalletQuote()}
											>
												Retry
											</Button>
										) : null}
									</div>
									{deployAmount.tax ? (
										<span className={deployWizardClasses.amountCaption}>{deployAmount.tax}</span>
									) : null}
									{deployAmount.caption ? (
										<span className={deployWizardClasses.amountCaption}>
											{deployAmount.caption}
										</span>
									) : null}
									{deployAmount.detail ? (
										<span className={deployWizardClasses.amountError}>{deployAmount.detail}</span>
									) : null}
								</div>
							) : null}
							<div className={deployWizardClasses.submitGroup}>
								<Button
									type={
										acceptedDeploymentHydrationFailed || walletTopUpAction ? "button" : "submit"
									}
									size="lg"
									disabled={primaryActionDisabled}
									aria-describedby={
										visibleSubmitBlockingReason ? "deploy-blocking-reason" : undefined
									}
									onClick={
										acceptedDeploymentHydrationFailed && acceptedDeploymentRecovery
											? () =>
													void acceptDeployment(
														acceptedDeploymentRecovery.target,
														acceptedDeploymentRecovery.replace,
													)
											: walletTopUpAction
												? () => walletTopUp.show(walletShortfallUsd)
												: undefined
									}
									className={deployWizardClasses.submit}
								>
									{submitting ? (
										<Spinner data-icon="inline-start" />
									) : acceptedDeploymentHydrationFailed ? (
										<RefreshCw data-icon="inline-start" />
									) : (
										<Rocket data-icon="inline-start" />
									)}
									{submitting
										? deployFormCopy.deploying
										: acceptedDeploymentHydrationFailed
											? "Retry"
											: deployLabel}
								</Button>
							</div>
						</div>
					</div>
					{visibleSubmitBlockingReason ? (
						<p
							id="deploy-blocking-reason"
							className={cn(
								deployWizardClasses.blockingReason,
								nameError ? "text-destructive" : "text-muted-foreground",
							)}
							role="status"
						>
							{visibleSubmitBlockingReason}
						</p>
					) : null}
				</div>
			</form>

			{/* Create a provider without leaving the wizard. */}
			<AddProviderDialog
				open={addProviderOpen}
				onOpenChange={setAddProviderOpen}
				onCreated={selectCreatedProvider}
			/>
			{wallet.data ? (
				<TopUpDialog
					{...walletTopUp.dialogProps}
					onComplete={() => {
						if (!submitting) void retryWalletQuote();
					}}
				/>
			) : null}
			<StripeCheckoutDialog
				open={checkoutSession !== null}
				onOpenChange={(next) => {
					if (!next) setCheckoutSession(null);
				}}
				clientSecret={checkoutSession?.clientSecret ?? null}
				cardlessTrial={checkoutSession?.cardlessTrial}
				title={`Complete ${checkoutSession?.tierLabel ?? "compute"} checkout`}
				description={
					checkoutSession?.cardlessTrial
						? "Review your free trial. No card required."
						: "Enter payment details without leaving this page. Redirect-based payment methods return here after confirmation."
				}
				summary={checkoutSession?.summary ?? null}
				onComplete={() => {
					if (checkoutSession) {
						void handleCheckoutComplete(checkoutSession.requestKey);
					}
				}}
				onExpired={() => {
					if (checkoutSession) handleCheckoutExpired(checkoutSession.requestKey);
				}}
			/>
		</div>
	);
}
