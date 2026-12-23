import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

describe("native WhatsApp egress contract", () => {
	it("qualifies the pinned physical sidecar artifact", () => {
		const sidecarRoot = join(import.meta.dir, "../../whatsapp-baileys-sidecar");
		const baileysRoot = realpathSync(join(sidecarRoot, "node_modules/baileys"));
		const packageJson = JSON.parse(readFileSync(join(baileysRoot, "package.json"), "utf-8")) as {
			name: string;
			version: string;
		};
		const noiseHandler = readFileSync(join(baileysRoot, "lib/Utils/noise-handler.js"), "utf-8");
		const socket = readFileSync(join(baileysRoot, "lib/Socket/socket.js"), "utf-8");
		const noiseTypes = readFileSync(join(baileysRoot, "lib/Utils/noise-handler.d.ts"), "utf-8");
		const sidecarRuntime = readFileSync(join(sidecarRoot, "src/runtime.ts"), "utf-8");
		const sidecarConfig = readFileSync(join(sidecarRoot, "src/config.ts"), "utf-8");
		const sidecarState = readFileSync(join(sidecarRoot, "src/sqlite-state.ts"), "utf-8");
		const auditedVersion = readFileSync(join(sidecarRoot, "src/audited-version.ts"), "utf-8");
		expect(packageJson.name).toBe("@whiskeysockets/baileys");
		expect(packageJson.version).toBe("7.3.0");
		expect(createHash("sha256").update(noiseHandler).digest("hex")).toBe(
			"9d91cf424e8e10c2a0202b67c41c3bffec49284fc0c41fb68ca2bbab84a1c5c3",
		);
		expect(createHash("sha256").update(socket).digest("hex")).toBe(
			"758977f72f0c513c81a40d34227c0320875b3517a2b0d7c9db4898c6e1d55418",
		);
		expect(createHash("sha256").update(noiseTypes).digest("hex")).toBe(
			"739038372a3464b26d57e4f258dcb8e8d162a11d625d885726410c880e216690",
		);
		expect(noiseHandler).toContain(
			"root = { publicKey: WA_CERT_DETAILS.PUBLIC_KEY, serial: WA_CERT_DETAILS.SERIAL }",
		);
		expect(noiseHandler).toContain(
			"Curve.verify(Buffer.from(root.publicKey), intermediate.details, intermediate.signature)",
		);
		expect(socket).not.toContain("clawdi.managedWhatsAppSocket");
		expect(noiseTypes).not.toMatch(/\bauthCert\s*[?:]/);
		expect(sidecarRuntime).not.toContain("authCert");
		expect(sidecarRuntime).not.toContain("waWebSocketUrl");
		expect(sidecarConfig).not.toContain("CLAWDI_WA_WEBSOCKET_URL");
		expect(sidecarRuntime.match(/makeWASocket\(/g)).toHaveLength(1);
		expect(sidecarRuntime).toContain("new SQLiteProviderState(");
		expect(sidecarRuntime).not.toContain("useMultiFileAuthState");
		expect(sidecarRuntime).not.toContain("fetchLatestBaileysVersion");
		expect(sidecarState).toContain('["account_id", input.sessionId]');
		expect(sidecarState).not.toMatch(/process\.kill|unlinkSync/);
		expect(auditedVersion).toContain('AUDITED_BAILEYS_RELEASE = "7.3.0"');
		expect(auditedVersion).toContain(
			'AUDITED_BAILEYS_SOURCE_COMMIT = "45acb77abe0bfe41d40928db5c7f3b363ddb3330"',
		);
		expect(auditedVersion).toContain('AUDITED_WHATSAPP_WEB_VERSION_TEXT = "2.3000.1060042243"');
	});
});
