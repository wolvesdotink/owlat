/** The part of a multi-day send's progress that says how long it runs. */
export interface SendPlanDays {
	/** 1-based day being sent right now. */
	day: number;
	totalDays: number;
	/** The audience count behind `totalDays` stopped early. */
	isTotalLowerBound: boolean;
	/** The plan leaves recipients unscheduled past its last day. */
	isTruncated: boolean;
	/** Contacts wait until their mailbox provider takes more mail. */
	isHoldingBack?: boolean;
}

/**
 * How firmly the plan's length may be quoted, as the catalog key's last part.
 * It is recomputed on every day of the send, so the firmest reading is "about":
 * a slower day makes it longer, and an audience that was only partly counted
 * can only make it longer than quoted.
 */
export function sendPlanLength(plan: SendPlanDays): 'about' | 'atLeast' | 'moreThan' {
	if (plan.isTruncated) return 'moreThan';
	return plan.isTotalLowerBound || plan.isHoldingBack ? 'atLeast' : 'about';
}
