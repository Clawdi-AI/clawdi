import {
	CHATWOOT_LOCALE,
	CLAWDI_HELP_COPY,
	SUPPORT_EMAIL,
	SUPPORT_MAILTO,
} from "@clawdi/shared/view";
import * as Sentry from "@sentry/tanstackstart-react";
import { toast } from "sonner";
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

const BASE_URL: string = import.meta.env.VITE_CHATWOOT_BASE_URL?.replace(/\/+$/, "") ?? "";
const WEBSITE_TOKEN: string = import.meta.env.VITE_CHATWOOT_WEBSITE_TOKEN ?? "";

/** Live chat loads only in hosted Web builds with a configured widget. */
export const CHATWOOT_LIVE_CHAT_AVAILABLE =
	import.meta.env.VITE_CLAWDI_HOSTED === "true" && Boolean(BASE_URL && WEBSITE_TOKEN);

type ChatwootOpen = (chatwoot: ChatwootApi) => void;

const SCRIPT_ID = "chatwoot-sdk";
const LOAD_ERROR_TOAST_ID = "chatwoot-load-error";
// How long a click waits for the widget before the user is pointed to email.
const OPEN_TIMEOUT_MS = 15_000;
const WIDGET_FRAME_ID = "chatwoot_live_chat_widget";
const SESSION_USER_KEY = "clawdi.chatwoot-session-user";

let acceptingOpens = false;
let pendingOpen: ChatwootOpen | null = null;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let load: "idle" | "started" | "failed" = "idle";
let signedInUserId: string | null = null;
// The user whose contact and conversation the loaded widget holds.
let sessionUserId: string | null = null;
let widgetReload: Promise<void> = Promise.resolve();

function requestOpen(open: ChatwootOpen): void {
	toast.dismiss(LOAD_ERROR_TOAST_ID);
	if (acceptingOpens && window.$chatwoot) {
		open(window.$chatwoot);
		return;
	}
	// Clicking again must not postpone the message.
	if (!pendingOpen) {
		openTimer = setTimeout(
			() => handleLoadFailure(new Error("Chatwoot was not ready in time")),
			OPEN_TIMEOUT_MS,
		);
	}
	pendingOpen = open;
	if (load === "failed") loadChatwoot();
}

function dropPendingOpen(): void {
	clearTimeout(openTimer);
	pendingOpen = null;
}

/** The next click tries again. Without a waiting click, nobody asked for the chat yet. */
function handleLoadFailure(error: Error): void {
	if (load === "started") load = "failed";
	Sentry.captureException(error);
	if (!pendingOpen) return;
	dropPendingOpen();
	toast.error("Live chat couldn't load", {
		id: LOAD_ERROR_TOAST_ID,
		description: `Try again, or email ${SUPPORT_EMAIL}.`,
		action: {
			label: CLAWDI_HELP_COPY.emailSupport,
			onClick: () => window.location.assign(SUPPORT_MAILTO),
		},
	});
}

/** Chatwoot's install snippet. After a failure, it loads again only what is missing. */
export function loadChatwoot(): void {
	if (!BASE_URL || !WEBSITE_TOKEN || load === "started") return;
	load = "started";
	if (window.$chatwoot) {
		if (window.$chatwoot.hasLoaded) return;
		// The SDK runs only once per page, so a widget that never loaded gets a new frame load.
		const frame = document.getElementById(WIDGET_FRAME_ID);
		if (frame instanceof HTMLIFrameElement) {
			frame.setAttribute("src", frame.src);
			return;
		}
		// The SDK failed before adding its frame, and would skip another run.
		window.$chatwoot = undefined;
	}
	document.getElementById(SCRIPT_ID)?.remove();
	const script = document.createElement("script");
	script.id = SCRIPT_ID;
	script.src = `${BASE_URL}/packs/js/sdk.js`;
	script.async = true;
	script.nonce = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content ?? "";
	// A script replaced by a later try can still finish, but no longer decides the outcome.
	script.onload = () => {
		if (!script.isConnected || window.$chatwoot) return;
		clearOtherUserSession();
		window.chatwootSDK?.run({ websiteToken: WEBSITE_TOKEN, baseUrl: BASE_URL });
		if (!window.$chatwoot) return;
		rememberSessionUser(signedInUserId);
		// It may finish after the failure message; the next click must not restart it.
		load = "started";
	};
	script.onerror = () => {
		if (script.isConnected) handleLoadFailure(new Error("Failed to load the Chatwoot SDK"));
	};
	document.body.appendChild(script);
}

/** Lets clicks open the widget, starting with one made before it was ready. */
export function acceptChatwootOpens(): () => void {
	acceptingOpens = true;
	if (load === "failed") load = "started";
	const open = pendingOpen;
	dropPendingOpen();
	if (open && window.$chatwoot) open(window.$chatwoot);
	return () => {
		acceptingOpens = false;
	};
}

/** A click waiting for the widget belongs to the user who made it. */
export function trackChatwootUser(userId: string | null): void {
	if (signedInUserId !== null && signedInUserId !== userId) dropPendingOpen();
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
function clearOtherUserSession(): void {
	if (signedInUserId !== null && storedSessionUser() === signedInUserId) return;
	for (const name of ["cw_conversation", `cw_user_${WEBSITE_TOKEN}`]) {
		// biome-ignore lint/suspicious/noDocumentCookie: The Cookie Store API is not available in every supported browser.
		document.cookie = `${name}=; Max-Age=0; path=/`;
	}
	rememberSessionUser(null);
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
	dropPendingOpen();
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
