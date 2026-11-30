import { type Href, useNavigation, usePreventRemove, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useAccountScope } from "@/platform/account-lifecycle";

/** Mutations keep their existing fences. Results invalidate the parent before dismissal. */
export function useSheet<Result = void>({
	fallback,
	busy = false,
	onResult,
}: {
	fallback: Href;
	busy?: boolean;
	onResult?: (result: Result) => Promise<unknown>;
}) {
	const scope = useAccountScope();
	const navigation = useNavigation();
	const router = useRouter();
	const mounted = useRef(true);
	const closing = useRef(false);
	const [completed, setCompleted] = useState(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const disablePrevention = usePreventRemove(busy && !completed);
	return {
		close: async (result?: Result) => {
			if (
				(busy && result === undefined) ||
				closing.current ||
				!scope.isCurrent() ||
				!navigation.isFocused()
			)
				return;
			closing.current = true;
			try {
				if (result !== undefined) await onResult?.(result);
				if (!mounted.current || !scope.isCurrent() || !navigation.isFocused()) return;
				// An in-flight mutation may hold this callback from before the busy render.
				setCompleted(true);
				disablePrevention();
				if (router.canDismiss()) router.dismiss();
				else router.replace(fallback);
			} finally {
				closing.current = false;
			}
		},
	};
}
