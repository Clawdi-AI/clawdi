import { constants } from "node:os";

export function runtimeStorageError(error: unknown, message: string): Error | null {
	if (!(error instanceof Error)) return null;
	let code = "code" in error ? error.code : undefined;
	const errno = "errno" in error ? error.errno : undefined;
	// libuv can leave EDQUOT unmapped while still reporting the system errno.
	if (errno === -constants.errno.EDQUOT) code = "EDQUOT";
	if (code !== "EDQUOT" && code !== "ENOSPC") return null;
	return Object.assign(new Error(`${message}: ${code}`), { code });
}
