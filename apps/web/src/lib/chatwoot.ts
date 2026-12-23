import { CHATWOOT_LOCALE } from "@clawdi/shared/view";
import * as Sentry from "@sentry/tanstackstart-react";
import { parseAgentPathname } from "@/lib/agent-routes";

// Official Website SDK surface: https://www.chatwoot.com/hc/user-guide/articles/1677587234
export type ChatwootSettings = Readonly<{
	hideMessageBubble: boolean;
	position: "left" | "right";
	type: "standard" | "expanded_bubble";
	widgetStyle: "standard" | "flat";
	darkMode: "light" | "dark" | "auto";
	locale: string;
}>;

export type ChatwootApi = {
	hasLoaded: boolean;
	darkMode: ChatwootSettings["darkMode"];
	setUser: (
		identifier: string,
		user: { name: string; email: string; avatar_url?: string; identifier_hash: string },
	) => void;
	reset: () => void;
	toggle: (state?: "open" | "close") => void;
	/** Attributes for the current conversation, or queued for the next one. */
	setConversationCustomAttributes: (attributes: Record<string, string | number>) => void;
	/** Applied only when the label exists in the Chatwoot account. */
	setLabel: (label: string) => void;
	toggleBubbleVisibility: (visibility: "hide" | "show") => void;
	setColorScheme: (scheme: ChatwootSettings["darkMode"]) => void;
};

// The bubble stays hidden until the signed-in user has been identified.
export const CHATWOOT_SETTINGS = {
	hideMessageBubble: true,
	position: "right",
	type: "standard",
	widgetStyle: "standard",
	darkMode: "auto",
	locale: CHATWOOT_LOCALE,
} as const satisfies ChatwootSettings;

export function shouldHideChatwoot(pathname: string): boolean {
	if (pathname === "/deploy" || /^\/terminal\/[^/]+\/?$/.test(pathname)) return true;
	const section = parseAgentPathname(pathname)?.section;
	return section === "console" || section === "files" || section === "terminal";
}

/** Live chat loads only in hosted Web builds with a configured widget. */
export const CHATWOOT_LIVE_CHAT_AVAILABLE =
	import.meta.env.VITE_CLAWDI_HOSTED === "true" &&
	Boolean(import.meta.env.VITE_CHATWOOT_BASE_URL && import.meta.env.VITE_CHATWOOT_WEBSITE_TOKEN);

type ChatwootOpen = (chatwoot: ChatwootApi) => void;

const WIDGET_FRAME_ID = "chatwoot_live_chat_widget";
const SESSION_USER_KEY = "clawdi.chatwoot-session-user";

let acceptingOpens = false;
let pendingOpen: ChatwootOpen | null = null;
let signedInUserId: string | null = null;
// The user whose contact and conversation the loaded widget holds.
let sessionUserId: string | null = null;
let widgetReload: Promise<void> = Promise.resolve();

function requestOpen(open: ChatwootOpen): void {
	if (acceptingOpens && window.$chatwoot) open(window.$chatwoot);
	else pendingOpen = open;
}

/** Lets clicks open the widget, starting with one made before it was ready. */
export function acceptChatwootOpens(): () => void {
	acceptingOpens = true;
	const open = pendingOpen;
	pendingOpen = null;
	if (open && window.$chatwoot) open(window.$chatwoot);
	return () => {
		acceptingOpens = false;
	};
}

/** A click waiting for the widget belongs to the user who made it. */
export function trackChatwootUser(userId: string | null): void {
	if (signedInUserId !== null && signedInUserId !== userId) pendingOpen = null;
	signedInUserId = userId;
}

function rememberSessionUser(userId: string | null): void {
	sessionUserId = userId;
	try {
		if (userId === null) window.localStorage.removeItem(SESSION_USER_KEY);
		else window.localStorage.setItem(SESSION_USER_KEY, userId);
	} catch {
		// Without storage, the next page load starts a new widget session.
	}
}

function storedSessionUser(): string | null {
	try {
		return window.localStorage.getItem(SESSION_USER_KEY);
	} catch {
		return null;
	}
}

/**
 * Run before the SDK loads. The SDK restores the last conversation from its cookies before
 * `setUser` can rebind the contact, so cookies left by another user are removed first.
 */
export function prepareChatwootSession(websiteToken: string): void {
	if (signedInUserId === null || storedSessionUser() !== signedInUserId) {
		for (const name of ["cw_conversation", `cw_user_${websiteToken}`]) {
			// biome-ignore lint/suspicious/noDocumentCookie: The Cookie Store API is not available in every supported browser.
			document.cookie = `${name}=; Max-Age=0; path=/`;
		}
	}
	rememberSessionUser(signedInUserId);
}

/** Resolves once the loaded widget holds no other user's session. */
export function claimChatwootSession(userId: string | null): Promise<void> {
	if (sessionUserId !== userId) {
		reloadWidget();
		rememberSessionUser(userId);
	}
	return widgetReload;
}

function reloadWidget(): void {
	const frame = document.getElementById(WIDGET_FRAME_ID);
	// The SDK announces `chatwoot:ready` only once, so a reset is tracked by its frame.
	if (frame) {
		widgetReload = new Promise((resolve) => {
			frame.addEventListener("load", () => resolve(), { once: true });
		});
	}
	window.$chatwoot?.reset();
}

/** Opens the widget, once it is ready for the signed-in user. */
export function openChatwoot(): void {
	requestOpen((chatwoot) => chatwoot.toggle("open"));
}

/**
 * Opens the widget with context for support: conversation attributes and a label,
 * which Chatwoot attaches to the conversation the visitor starts or continues.
 */
export function openChatwootWithContext(context: {
	conversationAttributes: Record<string, string | number>;
	label: string;
}): void {
	requestOpen((chatwoot) => {
		try {
			chatwoot.setConversationCustomAttributes(context.conversationAttributes);
			chatwoot.setLabel(context.label);
		} catch (error: unknown) {
			Sentry.captureException(error);
		}
		chatwoot.toggle("open");
	});
}

/** Chatwoot's documented logout step: clears the widget contact and conversation cookies. */
export function resetChatwoot(): void {
	if (typeof window === "undefined") return;
	pendingOpen = null;
	rememberSessionUser(null);
	if (window.$chatwoot?.hasLoaded) reloadWidget();
}

declare global {
	interface Window {
		chatwootSDK?: { run: (config: { websiteToken: string; baseUrl: string }) => void };
		chatwootSettings?: ChatwootSettings;
		$chatwoot?: ChatwootApi;
	}
}
