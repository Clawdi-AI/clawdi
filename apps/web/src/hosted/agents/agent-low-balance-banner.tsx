"use client";

import { useRouter } from "@tanstack/react-router";
import { LowBalanceBanner } from "@/hosted/billing/components/low-balance-banner";
import type { HostedDeployment } from "@/hosted/billing/contracts";
import { useWalletSnapshot } from "@/hosted/billing/wallet/wallet-query";
import { AUTO_RELOAD_SECTION_ID } from "@/hosted/billing/wallet/wallet-sections";
import { runtimeAiProviderAuthKind } from "@/hosted/runtimes";

/**
 * Wallet banner for one agent. Only agents on Clawdi AI spend the wallet on chat, so agents
 * using their own model never show it. A pending or declined auto-reload opens its own
 * confirm control in Wallet, never a new top-up that could charge twice.
 */
export function AgentLowBalanceBanner({
	deployment,
	className,
}: {
	deployment: HostedDeployment;
	className?: string;
}) {
	const router = useRouter();
	const usesClawdiAi = runtimeAiProviderAuthKind(deployment) === "managed";
	const wallet = useWalletSnapshot({ enabled: usesClawdiAi });
	// A failed refresh keeps the last balance in cache; that balance is no longer confirmed.
	if (!usesClawdiAi || !wallet.data || wallet.error) return null;
	const openWallet = (hash: string) =>
		void router.navigate({
			to: ".",
			search: (current) => ({ ...current, settings: "billing-wallet" }),
			hash,
			replace: true,
			resetScroll: false,
		});
	return (
		<div className={className}>
			<LowBalanceBanner
				compact
				wallet={wallet.data}
				hasWalletCompute={
					deployment.commercial_display?.compute_subscription?.funding_source === "wallet"
				}
				onTopUp={() => openWallet("")}
				onAutoReload={() => openWallet(AUTO_RELOAD_SECTION_ID)}
			/>
		</div>
	);
}
