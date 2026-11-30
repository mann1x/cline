import { describe, expect, it } from "vitest";
import {
	buildHubServiceConfig,
	elevatedHostScript,
	parseWhoamiSid,
	psQuote,
	resolveHubServicePaths,
} from "./hub-service";

describe("hub service", () => {
	it("stages under the data directory, the runtime per version", () => {
		const paths = resolveHubServicePaths(
			"C:\\Users\\m\\.cerebriline\\data",
			"3.0.71",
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
});
