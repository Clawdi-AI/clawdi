import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { useAuthActions } from "@/lib/auth-client";
import { openChatwoot } from "@/lib/chatwoot";
// The lifecycle fixture aliases the "@/" import to a stub; this contract needs the real client.
import { ChatwootClient } from "../../src/components/chatwoot-client";
import { emitSdk } from "./clerk-fixture";

type ChatwootUser = "user-a" | "user-b" | null;

function Controls() {
	const { signOut } = useAuthActions();
	return (
		<>
			<button type="button" onClick={openChatwoot}>
				Live chat
			</button>
			<button type="button" onClick={() => void signOut()}>
				Sign out
			</button>
		</>
	);
}

const router = createRouter({
	history: createMemoryHistory(),
	routeTree: createRootRoute({
		component: () => (
			<ThemeProvider>
				<Controls />
				<ChatwootClient />
				<Toaster />
			</ThemeProvider>
		),
	}),
});

window.chatwootTest = {
	signInAs: (user) => emitSdk({ userId: user, sessionId: user ? `session-${user}` : null }),
};
declare global {
	interface Window {
		chatwootTest: { signInAs: (user: ChatwootUser) => void };
	}
}
const element = document.getElementById("app");
if (!element) throw new Error("Missing test root");
window.chatwootTest.signInAs(
	new URLSearchParams(location.search).get("user") === "user-b" ? "user-b" : "user-a",
);
createRoot(element).render(
	<StrictMode>
		<RouterProvider router={router} />
	</StrictMode>,
);
