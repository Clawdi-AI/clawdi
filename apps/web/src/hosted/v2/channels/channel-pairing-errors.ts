import { ApiError, isApiAuthError, normalizeApiError } from "@/lib/api-errors";

/** The backend's sentence for this code is written for users, so it is safe to show. */
function isSharedWhatsAppBotUnavailable(error: unknown): boolean {
	return error instanceof ApiError && error.code === "whatsapp_shared_bot_unavailable";
}

function pairingErrorNormalizer(provider: "Discord" | "Telegram" | "WhatsApp") {
	return {
		isAuthError: isApiAuthError,
		normalizeError: (error: unknown) =>
			isApiAuthError(error) || isSharedWhatsAppBotUnavailable(error)
				? normalizeApiError(error)
				: `${provider} pairing is temporarily unavailable. Try again.`,
	};
}

export const TELEGRAM_PAIR_ERROR_NORMALIZER = pairingErrorNormalizer("Telegram");
export const DISCORD_PAIR_ERROR_NORMALIZER = pairingErrorNormalizer("Discord");
export const WHATSAPP_PAIR_ERROR_NORMALIZER = pairingErrorNormalizer("WhatsApp");
