import { describe, expect, it, vi } from "vitest";

vi.mock("@cline/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@cline/core")>()),
	runSubprocessEvent: vi.fn(),
}));

import { runSubprocessEvent } from "@cline/core";
import { authorizeConnectorEvent } from "./hooks";

const logger = { core: { log: vi.fn(), debug: vi.fn(), error: vi.fn() } };
const request = {
	adapter: "telegram",
	request: { actor: { participantKey: "telegram:id:1" }, context: {} },
} as never;

describe("authorizeConnectorEvent", () => {
	it("fails closed when the hook cannot decide", async () => {
		// pandorum, 2026-11-29: jq was missing from MSYS's login shell. A hook
		// that cannot run, or answers nothing usable, used to allow.
		const run = vi.mocked(runSubprocessEvent);
		for (const outcome of [
			() => Promise.reject(new Error("sh: jq: command not found")),
			() =>
				Promise.resolve({ exitCode: 127, stdout: "", stderr: "jq: not found" }),
			() =>
				Promise.resolve({
					exitCode: 0,
					stdout: "maybe",
					parseError: "bad json",
				}),
		]) {
			run.mockImplementationOnce(outcome as never);
			await expect(
				authorizeConnectorEvent("jq …", request, logger as never),
			).resolves.toMatchObject({
				action: "deny",
				reason: "authorization_hook_failed",
			});
		}
	});

	it("follows a hook that answers, and has nothing to decide without one", async () => {
		vi.mocked(runSubprocessEvent).mockResolvedValueOnce({
			exitCode: 0,
			stdout: '{"action":"allow"}',
			parsedJson: { action: "allow" },
		} as never);
		await expect(
			authorizeConnectorEvent("hook", request, logger as never),
		).resolves.toEqual({ action: "allow" });
		await expect(
			authorizeConnectorEvent(undefined, request, logger as never),
		).resolves.toEqual({ action: "allow" });
	});
});
