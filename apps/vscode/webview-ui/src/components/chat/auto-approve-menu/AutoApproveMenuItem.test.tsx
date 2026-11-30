import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import AutoApproveMenuItem from "./AutoApproveMenuItem"
import { ACTION_METADATA } from "./constants"

const mcp = ACTION_METADATA.find((action) => action.id === "useMcp")!

describe("AutoApproveMenuItem", () => {
	it("says behind an info icon that the MCP toggle approves only ticked tools", () => {
		render(<AutoApproveMenuItem action={mcp} isChecked={() => true} onToggle={vi.fn()} />)
		expect(screen.getByRole("img", { name: /only the MCP tools you have ticked/ })).toBeTruthy()
	})

	it("does not flip the toggle when the info icon is clicked", () => {
		const onToggle = vi.fn(async () => {})
		render(<AutoApproveMenuItem action={mcp} isChecked={() => true} onToggle={onToggle} />)
		fireEvent.click(screen.getByRole("img", { name: /only the MCP tools/ }))
		expect(onToggle).not.toHaveBeenCalled()
	})

	it("shows no info icon on a toggle that has nothing to add", () => {
		const read = ACTION_METADATA.find((action) => action.id === "readFiles")!
		render(<AutoApproveMenuItem action={read} isChecked={() => true} onToggle={vi.fn()} />)
		expect(screen.queryByRole("img")).toBeNull()
	})
})
