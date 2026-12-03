import { describe, expect, it } from "vitest";
import { bunNamedParams } from "./sqlite-db";

describe("named parameters under bun:sqlite (no schedule ever ran, 2026-12-03)", () => {
	it("binds a bare key under each prefix, keeps prefixed keys, leaves the rest", () => {
		const [bound] = bunNamedParams([{ now: "t", capacity: 10 }]) as [
			Record<string, unknown>,
		];
		expect(bound).toMatchObject({
			now: "t",
			":now": "t",
			"@now": "t",
			$now: "t",
			":capacity": 10,
		});
		const [kept] = bunNamedParams([{ ":now": "a", now: "b" }]) as [
			Record<string, unknown>,
		];
		expect(kept[":now"]).toBe("a");
		expect(kept["@now"]).toBe("b");
		expect(bunNamedParams(["x", 2])).toEqual(["x", 2]);
		const bytes = new Uint8Array([1]);
		expect(bunNamedParams([bytes])[0]).toBe(bytes);
		expect(bunNamedParams([null])).toEqual([null]);
	});
});
