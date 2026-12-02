import { describe, expect, it } from "vitest";
import {
	buildHubServiceConfig,
	elevatedHostScript,
	hubFirewallCommands,
	parseScQc,
	parseScQuery,
	parseWhoamiSid,
	psQuote,
	resolveHubServicePaths,
} from "./hub-service";

describe("hub service", () => {
	it("stages a plain cline off Windows", () => {
		expect(
			resolveHubServicePaths("/home/m/.cerebriline/data", "3.0.71", "linux")
				.runtimePath,
		).toBe("/home/m/.cerebriline/data/hub/runtime/3.0.71/cline");
	});

	it("stages under the data directory, the runtime per version", () => {
		const paths = resolveHubServicePaths(
			"C:\\Users\\m\\.cerebriline\\data",
			"3.0.71",
			"win32",
		);
		expect(paths.hostPath).toMatch(
			/hub[\\/]service[\\/]cerebriline-hub-service\.exe$/,
		);
		expect(paths.configPath).toMatch(/hub[\\/]service[\\/]service\.json$/);
		expect(paths.runtimePath).toMatch(
			/hub[\\/]runtime[\\/]3\.0\.71[\\/]cline\.exe$/,
		);
	});

	it("runs the staged CLI as the hub, keeping hub-only variables from the stop commands", () => {
		const config = buildHubServiceConfig({
			user: "manni",
			runtimePath: "C:\\d\\hub\\runtime\\3.0.71\\cline.exe",
			cwd: "C:\\Users\\manni",
			env: {
				CEREBRILINE_DIR: "C:\\spike\\home",
				CLINE_PROVIDER_SETTINGS_PATH: " C:\\p.json ",
				PATH: "C:\\Windows",
				CLINE_DATA_DIR: "",
			},
		});
		expect(config.command).toEqual([
			"C:\\d\\hub\\runtime\\3.0.71\\cline.exe",
			"--cline-hub-daemon",
			"--cwd",
			"C:\\Users\\manni",
		]);
		// The data directory travels; the rest of the shell does not.
		expect(config.env).toEqual({
			CEREBRILINE_DIR: "C:\\spike\\home",
			CLINE_PROVIDER_SETTINGS_PATH: "C:\\p.json",
		});
		expect(config.hubEnv.CLINE_RUN_AS_HUB_DAEMON).toBe("1");
		expect(config.env.CLINE_RUN_AS_HUB_DAEMON).toBeUndefined();
		expect(JSON.parse(config.hubEnv.CLINE_CONNECTOR_CLI_LAUNCH ?? "")).toEqual({
			launcher: "C:\\d\\hub\\runtime\\3.0.71\\cline.exe",
			connectArgsPrefix: ["connect"],
			cwd: "C:\\Users\\manni",
		});
		expect(config.stopCommands.map((c) => c.slice(1, 3))).toEqual([
			["hub", "drain"],
			["hub", "stop"],
		]);
	});

	it("reads the SID from whoami", () => {
		expect(parseWhoamiSid('"pandorum\\manni","S-1-5-21-1-2-3-1001"\r\n')).toBe(
			"S-1-5-21-1-2-3-1001",
		);
		expect(parseWhoamiSid("Access denied")).toBeUndefined();
	});

	it("elevates the host with quoted arguments", () => {
		expect(psQuote("it's")).toBe("'it''s'");
		const script = elevatedHostScript("C:\\a b\\host.exe", [
			"install",
			"--sid",
			"S-1-5",
		]);
		expect(script).toContain("-FilePath 'C:\\a b\\host.exe'");
		expect(script).toContain("-ArgumentList @('install', '--sid', 'S-1-5')");
		expect(script).toContain("-Verb RunAs -Wait -PassThru");
		expect(script).toContain("exit $p.ExitCode");
	});

	it("adds the firewall rule under the same prompt, keeping the host's exit code", () => {
		const script = elevatedHostScript(
			"C:\\h\\host.exe",
			["install"],
			hubFirewallCommands("C:\\d\\bin\\cline.exe"),
		);
		expect(script.match(/-Verb RunAs/g)?.length).toBe(1);
		const encoded = /-EncodedCommand', '([^']+)'/.exec(script)?.[1] ?? "";
		const inner = Buffer.from(encoded, "base64").toString("utf16le");
		expect(inner.indexOf("& 'C:\\h\\host.exe' @('install')")).toBe(0);
		expect(inner).toContain("$code = $LASTEXITCODE");
		expect(inner).toContain(
			"netsh advfirewall firewall add rule name='Cerebriline hub (other hubs)' dir=in action=allow program='C:\\d\\bin\\cline.exe' protocol=TCP profile=private",
		);
		expect(inner.endsWith("exit $code")).toBe(true);
	});
});

describe("sc.exe parsing", () => {
	it("reads the state and exit codes of sc query", () => {
		const text = `
SERVICE_NAME: CerebrilineHub
        TYPE               : 10  WIN32_OWN_PROCESS
        STATE              : 4  RUNNING
                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN)
        WIN32_EXIT_CODE    : 0  (0x0)
        SERVICE_EXIT_CODE  : 0  (0x0)
        CHECKPOINT         : 0x0
        WAIT_HINT          : 0x0`;
		expect(parseScQuery(text)).toEqual({
			state: "running",
			exitCode: 0,
			serviceExitCode: 0,
		});
		expect(
			parseScQuery(text.replace("4  RUNNING", "2  START_PENDING")).state,
		).toBe("starting");
		expect(parseScQuery("garbage").state).toBe("unknown");
	});

	it("reads the start type of sc qc, delayed included", () => {
		expect(parseScQc("        START_TYPE         : 3   DEMAND_START")).toEqual({
			startType: "manual",
			delayed: false,
		});
		expect(
			parseScQc("        START_TYPE         : 2   AUTO_START  (DELAYED)"),
		).toEqual({ startType: "auto", delayed: true });
		expect(
			parseScQc("        START_TYPE         : 4   DISABLED").startType,
		).toBe("disabled");
	});
});

describe("stageSandboxAssets", () => {
	it("copies the launcher from beside the CLI to beside the runtime", async () => {
		const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } =
			await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { stageSandboxAssets } = await import("./hub-service");
		const root = mkdtempSync(join(tmpdir(), "stage-sandbox-"));
		try {
			// The release layout: bin/cline.exe beside ../assets/sandbox.
			mkdirSync(join(root, "cli", "bin"), { recursive: true });
			mkdirSync(join(root, "cli", "assets", "sandbox"), { recursive: true });
			writeFileSync(join(root, "cli", "assets", "sandbox", "hook.dll"), "H");
			const runtime = join(root, "runtime", "3.0.70", "cline.exe");
			stageSandboxAssets(join(root, "cli", "bin", "cline.exe"), runtime);
			expect(
				readFileSync(
					join(root, "runtime", "3.0.70", "assets", "sandbox", "hook.dll"),
					"utf8",
				),
			).toBe("H");
			// A CLI without a launcher stages nothing and does not throw.
			stageSandboxAssets(join(root, "none", "cline.exe"), runtime);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
