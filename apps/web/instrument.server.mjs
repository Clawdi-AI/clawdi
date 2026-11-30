import * as Sentry from "@sentry/tanstackstart-react";
import { dataCollection } from "./src/lib/sentry-data-collection.mjs";

const dsn = process.env.VITE_SENTRY_DSN;

if (dsn) {
	Sentry.init({
		dsn,
		environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
		release: process.env.VERCEL_GIT_COMMIT_SHA,
		dataCollection,
		traceLifecycle: "static",
		tracesSampleRate: 0.1,
	});
}
