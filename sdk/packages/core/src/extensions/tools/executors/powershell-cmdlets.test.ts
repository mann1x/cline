import { describe, expect, it } from "vitest";
import { nearestCmdlets, unknownCmdletNote } from "./powershell-cmdlets";

describe("made-up PowerShell cmdlets (pandorum census, ol-206)", () => {
	it("names the nearest real ones", () => {
		expect(nearestCmdlets("Find-ChildItem")[0]).toBe("Get-ChildItem");
		expect(nearestCmdlets("Where-Name")[0]).toBe("Where-Object");
		expect(nearestCmdlets("Get-CimProcess")).toEqual(
			expect.arrayContaining(["Get-Process"]),
		);
		expect(nearestCmdlets("Extract-Content")).toEqual(
			expect.arrayContaining(["Get-Content"]),
		);
		expect(nearestCmdlets("Measure-Line")[0]).toMatch(/^Measure-/);
	});

	it("reads both PowerShell wordings and says nothing for anything else", () => {
		const ps5 =
			"Extract-Content : The term 'Extract-Content' is not recognized as the name of a cmdlet, function, script file, or operable program.";
		const ps7 =
			"The term 'Where-Name' is not recognized as a name of a cmdlet, function, script file, or executable program.";
		expect(unknownCmdletNote(ps5)).toContain(
			"`Extract-Content` is not a PowerShell command. Nearest real ones: ",
		);
		expect(unknownCmdletNote(ps7)).toContain("Where-Object");
		// A tool name or a fragment is not a cmdlet; neither is a real one.
		expect(
			unknownCmdletNote(
				"The term 'check_file' is not recognized as a name of a cmdlet",
			),
		).toBe("");
		expect(
			unknownCmdletNote(
				"The term 'Get-Process' is not recognized as a name of a cmdlet",
			),
		).toBe("");
		expect(unknownCmdletNote("all fine")).toBe("");
	});
});
