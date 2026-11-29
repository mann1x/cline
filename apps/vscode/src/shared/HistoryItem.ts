export type HistoryItem = {
	id: string
	ulid?: string // ULID for better tracking and metrics
	ts: number
	task: string
	tokensIn: number
	tokensOut: number
	cacheWrites?: number
	cacheReads?: number
	totalCost: number

	size?: number
	cwdOnTaskInitialization?: string
	conversationHistoryDeletedRange?: [number, number]
	isFavorited?: boolean
	/** Labels the user gave the conversation. See `shared/conversation-tags.ts`. */
	tags?: string[]

	modelId?: string
	/**
	 * Provider id the task ran on (from the SDK session record). Absent for
	 * tasks recorded before this field existed and for legacy imports —
	 * cost-display consumers treat an absent provider as "show", since
	 * there is nothing to key suppression on.
	 */
	apiProvider?: string
	isLegacy?: boolean
	/**
	 * How many errors the conversation showed: failed tool calls, provider
	 * errors, a stopped run. Counted as they happen, so it is absent for tasks
	 * recorded before the count existed.
	 */
	errorCount?: number
	/**
	 * Where the conversation's time went (the task header's time line, see
	 * shared/turn-clock.ts): working, waiting on the person, the last turn.
	 * Absent for conversations recorded before it was kept.
	 */
	timeWorkMs?: number
	timeWaitMs?: number
	timeLastTurnMs?: number

	/**
	 * What the session ran with, as label/value rows ready to display.
	 *
	 * Rendered on the host rather than carried raw, because deciding which
	 * settings are worth showing needs the shape of providers.json and the
	 * webview has no business knowing it. Empty for sessions recorded before
	 * the snapshot existed; the provider and model rows are still present,
	 * since those come from the session record itself.
	 */
	settings?: Array<{ label: string; value: string }>
}
