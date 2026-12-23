"use client";

import { resolveChatwootIdentity } from "@clawdi/shared/view";
import * as Sentry from "@sentry/tanstackstart-react";
import { useLocation } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useTheme } from "@/components/theme-provider";
import { useCurrentUser } from "@/lib/auth-client";
import {
	acceptChatwootOpens,
	CHATWOOT_SETTINGS,
	claimChatwootSession,
	loadChatwoot,
	shouldHideChatwoot,
	trackChatwootUser,
} from "@/lib/chatwoot";
import { getChatwootIdentifierHash } from "@/lib/chatwoot.functions";
import { env } from "@/lib/env";

export function ChatwootClient() {
	const { isLoaded, isSignedIn, user } = useCurrentUser();
	const { resolvedTheme } = useTheme();
	const pathname = useLocation({ select: (location) => location.pathname });
	const hidden = shouldHideChatwoot(pathname);
	const userId = user?.id;
	const userName = user?.fullName ?? null;
	const userEmail = user?.primaryEmailAddress?.emailAddress;
	const userImageUrl = user?.imageUrl ?? "";
	const identity = useMemo(
		() =>
			isLoaded && isSignedIn && userId
				? resolveChatwootIdentity({
						id: userId,
						fullName: userName,
						primaryEmailAddress: userEmail ? { emailAddress: userEmail } : null,
						imageUrl: userImageUrl,
					})
				: null,
		[isLoaded, isSignedIn, userEmail, userId, userImageUrl, userName],
	);
	const [ready, setReady] = useState(false);
	const [identifiedUserId, setIdentifiedUserId] = useState<string | null>(null);
	// Identification finished or failed; the widget session belongs to this user either way.
	const [settledUserId, setSettledUserId] = useState<string | null>(null);
	// Dev auth bypass has no Clerk session for the server-side identity hash.
	const enabled = identity !== null && !env.VITE_DEV_AUTH_BYPASS;

	useEffect(() => {
		if (isLoaded) trackChatwootUser(userId ?? null);
	}, [isLoaded, userId]);

	useEffect(() => {
		window.chatwootSettings = { ...CHATWOOT_SETTINGS, darkMode: resolvedTheme };
		const chatwoot = window.$chatwoot;
		if (!ready || !chatwoot) return;
		try {
			// The SDK reuses darkMode when reset() reloads the widget iframe.
			chatwoot.darkMode = resolvedTheme;
			chatwoot.setColorScheme(resolvedTheme);
		} catch (error: unknown) {
			Sentry.captureException(error);
		}
	}, [ready, resolvedTheme]);

	// The widget loads only once a user has signed in.
	useEffect(() => {
		if (enabled) loadChatwoot();
	}, [enabled]);

	useEffect(() => {
		const markReady = () => setReady(true);
		if (window.$chatwoot?.hasLoaded) markReady();
		window.addEventListener("chatwoot:ready", markReady);
		return () => window.removeEventListener("chatwoot:ready", markReady);
	}, []);

	// Identity validation: the identifier hash is computed server-side for the Clerk user.
	useEffect(() => {
		if (!ready || !isLoaded || env.VITE_DEV_AUTH_BYPASS) return;
		let active = true;
		const session = claimChatwootSession(userId ?? null);
		// A profile update keeps the open widget; another user starts over.
		const keepSameUser = (current: string | null) => (current === userId ? current : null);
		setIdentifiedUserId(keepSameUser);
		setSettledUserId(keepSameUser);
		if (!userId) return;
		const identify = async () => {
			const [result] = await Promise.all([identity ? getChatwootIdentifierHash() : null, session]);
			if (!active || !identity || !result) return;
			window.$chatwoot?.setUser(identity.id, {
				name: identity.name,
				email: identity.email,
				...(identity.avatarUrl ? { avatar_url: identity.avatarUrl } : {}),
				identifier_hash: result.identifierHash,
			});
			setIdentifiedUserId(identity.id);
		};
		identify()
			.catch((error: unknown) => Sentry.captureException(error))
			.then(() => session)
			.then(() => {
				if (active) setSettledUserId(userId);
			});
		return () => {
			active = false;
		};
	}, [identity, isLoaded, ready, userId]);

	const showBubble =
		ready && enabled && identity !== null && identifiedUserId === identity.id && !hidden;
	useEffect(() => {
		const chatwoot = window.$chatwoot;
		if (!ready || !chatwoot) return;
		if (!showBubble) chatwoot.toggle("close");
		chatwoot.toggleBubbleVisibility(showBubble ? "show" : "hide");
	}, [ready, showBubble]);

	// After the effect above, so its close on load cannot undo a click made before then.
	const acceptsOpens =
		ready && Boolean(userId) && (env.VITE_DEV_AUTH_BYPASS || settledUserId === userId);
	useEffect(() => {
		if (acceptsOpens) return acceptChatwootOpens();
	}, [acceptsOpens]);

	return null;
}
