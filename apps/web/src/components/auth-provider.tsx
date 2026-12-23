import { ClerkProvider } from "@clerk/tanstack-react-start";
import { ui } from "@clerk/ui";
import { shadcn } from "@clerk/ui/themes";
import { useRouter } from "@tanstack/react-router";
import { env } from "@/lib/env";

// Clerk lightens a hovered primary button, which drops its label below 4.5:1.
const appearance = {
	theme: shadcn,
	elements: {
		button: {
			'&[data-variant="solid"][data-color="primary"]:hover': {
				backgroundColor: "var(--primary-hover)",
			},
		},
	},
};

const isDevAuthBypass = env.VITE_DEV_AUTH_BYPASS;
export function AuthProvider({ children }: { children: React.ReactNode }) {
	const nonce = useRouter().options.ssr?.nonce;
	if (isDevAuthBypass) return <>{children}</>;

	return (
		<ClerkProvider
			ui={ui}
			nonce={nonce}
			appearance={appearance}
			publishableKey={env.VITE_CLERK_PUBLISHABLE_KEY}
			signInFallbackRedirectUrl="/"
			signInUrl="/sign-in"
			signUpFallbackRedirectUrl="/"
			signUpUrl="/sign-up"
		>
			{children}
		</ClerkProvider>
	);
}
