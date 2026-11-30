// Preserve the collection policy of Sentry v10's sendDefaultPii: false.
const identifyingKeys = ["forwarded", "-ip", "remote-", "via", "-user"];

export const dataCollection = {
	userInfo: false,
	cookies: false,
	httpHeaders: {
		request: { deny: identifyingKeys },
		response: { deny: identifyingKeys },
	},
	httpBodies: [],
	urlQueryParams: { deny: identifyingKeys },
	genAI: { inputs: false, outputs: false },
	databaseQueryData: false,
	queues: false,
	graphQL: { document: false, variables: false },
};
