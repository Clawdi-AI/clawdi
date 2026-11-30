import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

let preventRemove = false;
const dismissed = mock(() => {});
mock.module("expo-router", () => ({
	useNavigation: () => ({ isFocused: () => true }),
	usePreventRemove: (prevent: boolean) => {
		preventRemove = prevent;
		return () => {
			preventRemove = false;
		};
	},
	useRouter: () => ({
		canDismiss: () => true,
		dismiss: () => {
			if (!preventRemove) dismissed();
		},
	}),
}));
mock.module("@/platform/account-lifecycle", () => ({
	useAccountScope: () => ({ isCurrent: () => true }),
}));

const { useSheet } = await import("./use-sheet");

test("a successful mutation closes a busy sheet through the handler from before the mutation", async () => {
	let close: ReturnType<typeof useSheet<boolean>>["close"] | undefined;
	function Sheet({ busy }: { busy: boolean }) {
		close = useSheet<boolean>({ fallback: "/skills", busy }).close;
		return null;
	}

	renderToStaticMarkup(<Sheet busy={false} />);
	const closeAfterMutation = close;
	if (!closeAfterMutation) throw new Error("Sheet did not render");
	const mutation = Promise.withResolvers<void>();
	const finishing = mutation.promise.then(() => closeAfterMutation(true));

	renderToStaticMarkup(<Sheet busy />);
	expect(preventRemove).toBe(true);
	mutation.resolve();
	await finishing;

	expect(dismissed).toHaveBeenCalledTimes(1);
});
