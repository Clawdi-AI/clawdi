import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import type {} from "./chatwoot.browser";

const WIDGET = "https://support.example.com";

/**
 * Follows the Website SDK: it runs once per page, the frame loads with the `cw_conversation` cookie, `chatwoot:ready`
 * fires only for the first load, `reset()` clears the cookies and reloads the frame, and
 * `setUser` shows the new contact only after the server answers.
 */
const SDK = `
window.chatwootSDK = { run({ websiteToken, baseUrl }) {
	if (window.$chatwoot) return;
	const cookie = (name) => document.cookie.split("; ").find((c) => c.startsWith(name + "="))?.split("=")[1];
	const drop = (name) => { document.cookie = name + "=; Max-Age=0; path=/"; };
	const userCookie = "cw_user_" + websiteToken;
	const url = baseUrl + "/widget?website_token=" + websiteToken;
	const holder = document.createElement("div");
	holder.hidden = true;
	const frame = document.createElement("iframe");
	frame.id = "chatwoot_live_chat_widget";
	frame.title = "Live chat widget";
	frame.src = cookie("cw_conversation") ? url + "&cw_conversation=" + cookie("cw_conversation") : url;
	const send = (event, value) => frame.contentWindow.postMessage({ event, ...value }, "*");
	let resetTriggered = false;
	window.chatwootOpens = [];
	window.$chatwoot = {
		hasLoaded: false, isOpen: false, darkMode: "light",
		toggle(state) {
			const open = state === undefined ? !this.isOpen : state === "open";
			if (open !== this.isOpen) window.chatwootOpens.push(open);
			this.isOpen = open;
			holder.hidden = !open;
		},
		toggleBubbleVisibility() {}, setColorScheme() {}, setLabel() {}, setConversationCustomAttributes() {},
		setUser(identifier) {
			if (cookie(userCookie) === identifier) return;
			send("set-user", { identifier });
			document.cookie = userCookie + "=" + identifier + "; path=/";
		},
		reset() {
			if (this.isOpen) this.toggle();
			drop("cw_conversation"); drop(userCookie);
			frame.src = url;
			resetTriggered = true;
		},
	};
	window.addEventListener("message", ({ data, source }) => {
		if (source !== frame.contentWindow) return;
		document.cookie = "cw_conversation=" + data.token + "; path=/";
		if (data.event !== "loaded") return;
		window.$chatwoot.hasLoaded = true;
		if (!resetTriggered) window.dispatchEvent(new Event("chatwoot:ready"));
	});
	holder.append(frame);
	document.body.append(holder);
} };`;

const FRAME = `<!doctype html><p id="conversation"></p><script>
const show = (token) => { document.getElementById("conversation").textContent = "Conversation of " + token; };
const token = new URLSearchParams(location.search).get("cw_conversation") || "nobody";
show(token);
window.onload = () => {
	window.addEventListener("message", async ({ data }) => {
		if (data.event !== "set-user") return;
		await fetch("/set_user?identifier=" + data.identifier);
		show(data.identifier);
		parent.postMessage({ event: "token", token: data.identifier }, "*");
	});
	parent.postMessage({ event: "loaded", token }, "*");
};
</script>`;

async function stubWidget(context: BrowserContext) {
	const sdk = Promise.withResolvers<void>();
	const setUser = Promise.withResolvers<void>();
	const identified: string[] = [];
	await context.route(`${WIDGET}/**`, async (route) => {
		const url = new URL(route.request().url());
		if (url.pathname === "/set_user") {
			identified.push(url.searchParams.get("identifier") ?? "");
			await setUser.promise;
			return route.fulfill({ json: {} }).catch(() => undefined);
		}
		if (url.pathname === "/widget") return route.fulfill({ contentType: "text/html", body: FRAME });
		await sdk.promise;
		return route.fulfill({ contentType: "text/javascript", body: SDK });
	});
	return { releaseSdk: sdk.resolve, releaseSetUser: setUser.resolve, identified };
}

const liveChat = (page: Page) => page.getByRole("button", { name: "Live chat" });
const conversation = (page: Page) =>
	page.frameLocator("#chatwoot_live_chat_widget").locator("#conversation");
const opens = (page: Page) =>
	page.evaluate(() => (window as Window & { chatwootOpens?: boolean[] }).chatwootOpens);

test("a click before the widget loads opens the chat and keeps it open", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSetUser();
	await page.goto("/e2e/auth/chatwoot.html");
	await liveChat(page).click();
	widget.releaseSdk();
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of user-a");
	await page.waitForLoadState("networkidle");
	expect(await opens(page)).toEqual([true]);
});

test("the widget stays closed on load without a click", async ({ page, context }) => {
	const widget = await stubWidget(context);
	widget.releaseSdk();
	widget.releaseSetUser();
	await page.goto("/e2e/auth/chatwoot.html");
	await expect(conversation(page)).toHaveText("Conversation of user-a");
	await expect(conversation(page)).toBeHidden();
	expect(await opens(page)).toEqual([]);
});

test("a conversation left by another user never loads for the next one", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSdk();
	await context.addCookies([
		{ name: "cw_conversation", value: "user-a", url: "http://127.0.0.1:3111" },
		{ name: "cw_user_e2e-website-token", value: "user-a", url: "http://127.0.0.1:3111" },
	]);
	await page.addInitScript(() => localStorage.setItem("clawdi.chatwoot-session-user", "user-a"));
	await page.goto("/e2e/auth/chatwoot.html?user=user-b");
	await liveChat(page).click();
	// The server has not rebound the contact yet, so only an empty session may show.
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of nobody");
	await expect.poll(() => widget.identified).toEqual(["user-b"]);
	widget.releaseSetUser();
	await expect(conversation(page)).toHaveText("Conversation of user-b");
});

for (const signOut of [true, false]) {
	test(`${signOut ? "signing out" : "an account switch"} closes the chat and starts a new session`, async ({
		page,
		context,
	}) => {
		const widget = await stubWidget(context);
		widget.releaseSdk();
		widget.releaseSetUser();
		await page.goto("/e2e/auth/chatwoot.html");
		await liveChat(page).click();
		await expect(conversation(page)).toBeVisible();
		await expect(conversation(page)).toHaveText("Conversation of user-a");
		if (signOut) {
			await page.getByRole("button", { name: "Sign out" }).click();
			await expect(conversation(page)).toBeHidden();
			await expect(conversation(page)).toHaveText("Conversation of nobody");
		}
		await page.evaluate(() => window.chatwootTest.signInAs("user-b"));
		await expect(conversation(page)).toBeHidden();
		await expect(conversation(page)).toHaveText("Conversation of user-b");
		expect(await opens(page)).toEqual([true, false]);
		await liveChat(page).click();
		await expect(conversation(page)).toBeVisible();
		await expect(conversation(page)).toHaveText("Conversation of user-b");
		expect(widget.identified).toEqual(["user-a", "user-b"]);
	});
}

test("a waiting click does not open the chat for the next user", async ({ page, context }) => {
	const widget = await stubWidget(context);
	widget.releaseSetUser();
	await page.goto("/e2e/auth/chatwoot.html");
	await liveChat(page).click();
	await page.evaluate(() => window.chatwootTest.signInAs("user-b"));
	widget.releaseSdk();
	await expect(conversation(page)).toHaveText("Conversation of user-b");
	await expect(conversation(page)).toBeHidden();
	expect(await opens(page)).toEqual([]);
});

const loadError = (page: Page) => page.getByText("Live chat couldn't load");

test("a blocked script reports the failure, and the next click loads the chat", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSdk();
	widget.releaseSetUser();
	let requests = 0;
	await context.route(`${WIDGET}/packs/js/sdk.js`, (route) => {
		requests += 1;
		return requests < 3 ? route.abort("blockedbyclient") : route.fallback();
	});
	await page.goto("/e2e/auth/chatwoot.html");
	await expect.poll(() => requests).toBe(1);
	await expect(page.locator("#chatwoot-sdk")).toBeAttached();
	// Nobody asked for the chat yet, so its failure stays quiet.
	await expect(loadError(page)).toBeHidden();

	await liveChat(page).click();
	await expect(loadError(page)).toBeVisible();
	await expect(page.getByText("support@clawdi.ai")).toBeVisible();
	await expect(page.getByRole("button", { name: "Email support" })).toBeVisible();
	expect(requests).toBe(2);

	await liveChat(page).click();
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of user-a");
	await expect(loadError(page)).toBeHidden();
	expect(requests).toBe(3);
	expect(await opens(page)).toEqual([true]);
});

test("a widget that never becomes ready reports the failure, and the next click loads it", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSdk();
	widget.releaseSetUser();
	let stalled = true;
	await context.route(`${WIDGET}/widget?*`, (route) =>
		stalled
			? route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
			: route.fallback(),
	);
	await page.clock.install();
	await page.goto("/e2e/auth/chatwoot.html");
	await expect(page.locator("#chatwoot_live_chat_widget")).toBeAttached();
	await liveChat(page).click();
	await page.clock.fastForward(10_000);
	await expect(loadError(page)).toBeHidden();
	await liveChat(page).click();
	await page.clock.fastForward(5_000);
	await expect(loadError(page)).toBeVisible();

	stalled = false;
	await liveChat(page).click();
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of user-a");
	expect(await opens(page)).toEqual([true]);
});

test("a replaced script finishing after an account switch does not claim the old widget", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSdk();
	const firstScript = Promise.withResolvers<void>();
	const frame = Promise.withResolvers<void>();
	let scripts = 0;
	await context.route(`${WIDGET}/packs/js/sdk.js?*`, async (route) => {
		scripts += 1;
		if (scripts > 1) return route.fallback();
		await firstScript.promise;
		return route.fulfill({
			contentType: "text/javascript",
			body: `${SDK} document.documentElement.dataset.firstScript = "ran";`,
		});
	});
	await context.route(`${WIDGET}/widget?*`, async (route) => {
		await frame.promise;
		return route.fallback();
	});
	await context.addCookies([
		{ name: "cw_conversation", value: "user-a", url: "http://127.0.0.1:3111" },
		{ name: "cw_user_e2e-website-token", value: "user-a", url: "http://127.0.0.1:3111" },
	]);
	await page.addInitScript(() => localStorage.setItem("clawdi.chatwoot-session-user", "user-a"));
	// Chromium joins a second request for a pending URL; separate URLs let the scripts finish apart.
	await page.addInitScript(() => {
		const src = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
		let attempt = 0;
		Object.defineProperty(HTMLScriptElement.prototype, "src", {
			...src,
			set(value: string) {
				src?.set?.call(this, value.endsWith("/sdk.js") ? `${value}?attempt=${++attempt}` : value);
			},
		});
	});
	await page.clock.install();
	await page.goto("/e2e/auth/chatwoot.html", { waitUntil: "commit" });
	await liveChat(page).click();
	await page.clock.fastForward(15_000);
	await expect(loadError(page)).toBeVisible();

	// The second script creates user-a's widget, which has not loaded when the account changes.
	await liveChat(page).click();
	await expect(page.locator("#chatwoot_live_chat_widget")).toHaveAttribute(
		"src",
		/cw_conversation=user-a/,
	);
	await page.evaluate(() => window.chatwootTest.signInAs("user-b"));
	firstScript.resolve();
	await expect(page.locator("html")).toHaveAttribute("data-first-script", "ran");
	frame.resolve();

	await liveChat(page).click();
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of nobody");
	widget.releaseSetUser();
	await expect(conversation(page)).toHaveText("Conversation of user-b");
	await expect(page.locator("#chatwoot_live_chat_widget")).toHaveCount(1);
	expect(widget.identified).toEqual(["user-b"]);
});

test("a script finishing after the failure message waits for a new click", async ({
	page,
	context,
}) => {
	const widget = await stubWidget(context);
	widget.releaseSetUser();
	const frame = Promise.withResolvers<void>();
	await context.route(`${WIDGET}/widget?*`, async (route) => {
		await frame.promise;
		return route.fallback();
	});
	await page.clock.install();
	await page.goto("/e2e/auth/chatwoot.html", { waitUntil: "commit" });
	await liveChat(page).click();
	await page.clock.fastForward(15_000);
	await expect(loadError(page)).toBeVisible();

	widget.releaseSdk();
	const frameElement = page.locator("#chatwoot_live_chat_widget");
	await expect(frameElement).toBeAttached();
	expect(await opens(page)).toEqual([]);
	await frameElement.evaluate((element) => {
		new MutationObserver(() => {
			document.documentElement.dataset.frameRestarted = "true";
		}).observe(element, { attributeFilter: ["src"] });
	});
	// The widget is loading normally, so this click waits for it instead of restarting it.
	await liveChat(page).click();
	frame.resolve();
	await expect(conversation(page)).toBeVisible();
	await expect(conversation(page)).toHaveText("Conversation of user-a");
	await expect(page.locator("html")).not.toHaveAttribute("data-frame-restarted");
	expect(await opens(page)).toEqual([true]);
});
