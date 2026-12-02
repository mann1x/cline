import { ChevronDownIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { matchesFilter } from "@/utils/text-filter"

/**
 * A long list of names to pick one from, filtered as you type: the API
 * configuration profile bar's rule (every word typed appears in the name, any
 * order, any case), for every other place that picks a profile.
 *
 * `fixed` entries sit above the names and are never filtered out (a "the
 * session's own model" choice, a missing profile still named somewhere).
 */
export interface FilterableNameSelectProps {
	id?: string
	value: string
	names: readonly string[]
	fixed?: ReadonlyArray<{ value: string; label: string }>
	onChange: (value: string) => void
	placeholder?: string
	/** What the list says when nothing matches the filter; profiles by default. */
	noMatch?: (query: string) => string
}

export const FilterableNameSelect = ({
	id,
	value,
	names,
	fixed = [],
	onChange,
	placeholder,
	noMatch = (query) => `No profile matches “${query}”.`,
}: FilterableNameSelectProps) => {
	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState("")
	const [highlight, setHighlight] = useState(0)
	const rootRef = useRef<HTMLDivElement>(null)
	const listRef = useRef<HTMLUListElement>(null)

	const labelOf = (candidate: string) => fixed.find((entry) => entry.value === candidate)?.label ?? candidate
	const options = useMemo(() => {
		const filtered = names.filter((name) => matchesFilter(query, name))
		return [...fixed, ...filtered.map((name) => ({ value: name, label: name }))]
	}, [names, fixed, query])

	useEffect(() => {
		if (!open) return
		const close = (event: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
				setOpen(false)
				setQuery("")
			}
		}
		document.addEventListener("mousedown", close)
		return () => document.removeEventListener("mousedown", close)
	}, [open])

	// A new filter starts the highlight on the first name it left.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `query` is the trigger.
	useEffect(() => {
		setHighlight(query.trim() && options.length > fixed.length ? fixed.length : 0)
	}, [query])

	useEffect(() => {
		listRef.current?.children[highlight]?.scrollIntoView?.({ block: "nearest" })
	}, [highlight])

	const pick = (next: string) => {
		onChange(next)
		setOpen(false)
		setQuery("")
	}

	return (
		<div className="relative" ref={rootRef}>
			<div className="flex items-center rounded-sm border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)]">
				<input
					aria-autocomplete="list"
					aria-controls={id ? `${id}-list` : undefined}
					aria-expanded={open}
					className="w-full bg-transparent px-2 py-1.5 text-sm text-[var(--vscode-input-foreground)] outline-none"
					id={id}
					onChange={(event) => {
						setQuery(event.target.value)
						setOpen(true)
					}}
					onFocus={(event) => {
						setOpen(true)
						event.target.select()
					}}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown") {
							event.preventDefault()
							setOpen(true)
							setHighlight((index) => Math.min(index + 1, options.length - 1))
						} else if (event.key === "ArrowUp") {
							event.preventDefault()
							setHighlight((index) => Math.max(index - 1, 0))
						} else if (event.key === "Enter") {
							event.preventDefault()
							const chosen = options[highlight]
							if (open && chosen) pick(chosen.value)
						} else if (event.key === "Escape") {
							setOpen(false)
							setQuery("")
						}
					}}
					placeholder={placeholder ?? "Select, or type to filter…"}
					role="combobox"
					value={open ? query : labelOf(value)}
				/>
				<ChevronDownIcon
					aria-hidden="true"
					className="mr-2 size-4 shrink-0 opacity-60"
					onMouseDown={(event) => {
						event.preventDefault()
						setOpen((was) => !was)
					}}
				/>
			</div>
			{open && (
				<ul
					className="absolute z-50 mt-1 max-h-72 w-full overflow-auto rounded-sm border border-[var(--vscode-dropdown-border,var(--vscode-panel-border))] bg-[var(--vscode-dropdown-background)] py-1 text-sm shadow-lg"
					id={id ? `${id}-list` : undefined}
					ref={listRef}
					role="listbox">
					{options.map((option, index) => (
						<li
							aria-selected={option.value === value}
							className={`cursor-pointer px-2 py-1 ${index === highlight ? "bg-[var(--vscode-list-activeSelectionBackground)] text-[var(--vscode-list-activeSelectionForeground)]" : ""} ${index === fixed.length - 1 && fixed.length > 0 ? "border-b border-[var(--vscode-panel-border)]" : ""}`}
							key={`${index < fixed.length ? "fixed" : "name"}:${option.value}`}
							onMouseDown={(event) => {
								event.preventDefault()
								pick(option.value)
							}}
							onMouseEnter={() => setHighlight(index)}
							role="option">
							{option.label}
						</li>
					))}
					{options.length === fixed.length && query.trim() && (
						<li className="px-2 py-1 text-[var(--vscode-descriptionForeground)]">{noMatch(query.trim())}</li>
					)}
				</ul>
			)}
		</div>
	)
}
