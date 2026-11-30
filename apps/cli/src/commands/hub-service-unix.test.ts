import { describe, expect, it } from "vitest";
import { buildHubServiceConfig } from "./hub-service";
import {
	buildLaunchdPlist,
	buildSystemdUnit,
	parseLaunchctlPrint,
	parseSystemdShow,
	systemdQuote,
	systemdState,
	unixServiceBackend,
} from "./hub-service-unix";

const config = buildHubServiceConfig({
	user: "m",
	runtimePath: "/d/hub/runtime/3.0.71/cline",
	cwd: "/home/m",
	env: { CEREBRILINE_DIR: "/home/m/.cereb 100%", PATH: "/usr/bin" },
});

describe("systemd unit", () => {
	it("quotes for systemd: escapes, specifiers and variables", () => {
		expect(systemdQuote('a "b" \\ 100% $HOME')).toBe(
			'"a \\"b\\" \\\\ 100%% $$HOME"',
		);
	});

	it("keeps hub-only variables on ExecStart, not in Environment", () => {
		const unit = buildSystemdUnit(config, "/d/hub/service/service.log");
		expect(unit).toContain(
			'Environment="CEREBRILINE_DIR=/home/m/.cereb 100%%"',
		);
		expect(unit).not.toMatch(/^Environment=.*CLINE_RUN_AS_HUB_DAEMON/m);
		const start = unit.match(/^ExecStart=(.*)$/m)?.[1] ?? "";
		expect(start.startsWith('"/usr/bin/env" "CLINE_RUN_AS_HUB_DAEMON=1"')).toBe(
			true,
		);
		expect(start).toContain(
			'"/d/hub/runtime/3.0.71/cline" "--cline-hub-daemon" "--cwd" "/home/m"',
		);
		// The connector launch spec is JSON: its quotes are escaped.
		expect(start).toContain('"CLINE_CONNECTOR_CLI_LAUNCH={\\"launcher\\"');
	});

	it("drains with a wait, then stops, inside the stop timeout", () => {
		const unit = buildSystemdUnit(config, "/log");
		expect(unit.match(/^ExecStop=.*$/gm)).toEqual([
			'ExecStop="/d/hub/runtime/3.0.71/cline" "hub" "drain" "--reason" "service stop" "--wait" "45"',
			'ExecStop="/d/hub/runtime/3.0.71/cline" "hub" "stop"',
		]);
		expect(unit).toContain("TimeoutStopSec=60");
		// Path settings are not quoted: systemd calls a quoted one "not absolute".
		expect(unit).toContain("WorkingDirectory=/home/m\n");
		expect(unit).toContain("StandardOutput=append:/log\n");
		expect(unit).toContain("Restart=on-failure");
		expect(unit).toContain("WantedBy=default.target");
	});

	it("reads systemctl show", () => {
		const show = parseSystemdShow(
			"ActiveState=active\nUnitFileState=enabled\nExecMainStatus=0\n",
		);
		expect(show.UnitFileState).toBe("enabled");
		expect(systemdState(show)).toBe("running");
		expect(systemdState({ ActiveState: "failed" })).toBe("stopped");
	});
});

describe("launchd plist", () => {
	it("runs the hub at login, back after a crash, never after a clean stop", () => {
		const plist = buildLaunchdPlist(config, "/d/hub/service/service.log");
		expect(plist).toContain("<string>ai.cerebriline.hub</string>");
		expect(plist).toContain("<string>--cline-hub-daemon</string>");
		expect(plist).toMatch(
			/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/,
		);
		expect(plist).toContain("<key>CLINE_RUN_AS_HUB_DAEMON</key>");
		// XML-escaped JSON.
		expect(plist).toContain("{&quot;launcher&quot;:");
	});

	it("reads launchctl print", () => {
		expect(
			parseLaunchctlPrint("\tstate = running\n\tlast exit code = 0\n"),
		).toEqual({ state: "running", serviceExitCode: 0 });
		expect(parseLaunchctlPrint("\tstate = not running\n").state).toBe(
			"stopped",
		);
	});
});

describe("backend choice", () => {
	it("systemd on Linux, launchd on macOS, none on Windows", () => {
		expect(unixServiceBackend("linux")).toBeDefined();
		expect(unixServiceBackend("darwin")).toBeDefined();
		expect(unixServiceBackend("win32")).toBeUndefined();
	});
});
