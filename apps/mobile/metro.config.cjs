const { getSentryExpoConfig } = require("@sentry/react-native/metro");
const { withUniwindConfig } = require("uniwind/metro");

// Sentry installs Expo's Debug ID serializer hook before UniWind wraps Metro.
const config = getSentryExpoConfig(__dirname, { includeWebReplay: false });

module.exports = withUniwindConfig(config, {
	cssEntryFile: "./global.css",
	dtsFile: "./uniwind-types.d.ts",
});
