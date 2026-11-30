import { AutoApprovalSettings } from "@shared/AutoApprovalSettings"

export interface ActionMetadata {
	id: keyof AutoApprovalSettings["actions"] | "enableNotifications"
	label: string
	shortName: string
	icon: string
	/** A note behind an info icon beside the label: what the toggle does not say. */
	info?: string
	subAction?: ActionMetadata
	sub?: boolean
	parentActionId?: string
}
