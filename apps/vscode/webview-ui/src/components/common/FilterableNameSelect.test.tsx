import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { FilterableNameSelect } from "./FilterableNameSelect"

const names = ["eleven2go / omnimerge-v6-mtp_tb:27b-q4km-128k", "eleven2gox - v9-agentic q4_k_m", "local qwen36 27b 128k"]
const fixed = [{ value: "__session__", label: "The session's own model" }]

describe("FilterableNameSelect", () => {
	it("shows the chosen entry's label when closed", () => {
		render(<FilterableNameSelect fixed={fixed} id="p" names={names} onChange={() => {}} value="__session__" />)
		expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("The session's own model")
	})

	it("filters names by every typed word, keeping the fixed entries", () => {
		render(<FilterableNameSelect fixed={fixed} id="p" names={names} onChange={() => {}} value="__session__" />)
		const input = screen.getByRole("combobox")
		fireEvent.focus(input)
		fireEvent.change(input, { target: { value: "128k qwen" } })
		const options = screen.getAllByRole("option").map((option) => option.textContent)
		expect(options).toEqual(["The session's own model", "local qwen36 27b 128k"])
	})

	it("picks the first match with Enter", () => {
		const onChange = vi.fn()
		render(<FilterableNameSelect fixed={fixed} id="p" names={names} onChange={onChange} value="__session__" />)
		const input = screen.getByRole("combobox")
		fireEvent.focus(input)
		fireEvent.change(input, { target: { value: "v9" } })
		fireEvent.keyDown(input, { key: "Enter" })
		expect(onChange).toHaveBeenCalledWith("eleven2gox - v9-agentic q4_k_m")
	})

	it("says when nothing matches", () => {
		render(<FilterableNameSelect fixed={fixed} id="p" names={names} onChange={() => {}} value="__session__" />)
		const input = screen.getByRole("combobox")
		fireEvent.focus(input)
		fireEvent.change(input, { target: { value: "nonexistent" } })
		expect(screen.getByText(/No profile matches/)).toBeTruthy()
	})
})
