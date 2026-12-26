import { MailCheckIcon, MegaphoneIcon, WorkflowIcon, type IconComponent } from '@coolicons/vue';

export type ProviderRouteMessageType = 'campaign' | 'transactional' | 'automation';
export type ProviderRouteStrategy =
	| 'single'
	| 'priority_failover'
	| 'workload_split'
	| 'adaptive_mix';

/**
 * Strategies the ramp controller owns. They are never offered in the picker —
 * an operator cannot meaningfully choose a strategy whose control variable
 * (the per-cell own-MTA share) is written by the controller — but a route
 * already using one must still render, and must survive an unrelated edit
 * instead of being silently downgraded to the first pickable option.
 */
export const CONTROLLER_OWNED_STRATEGIES: readonly ProviderRouteStrategy[] = ['adaptive_mix'];

export function isControllerOwnedStrategy(strategy: string): boolean {
	// The haystack is widened rather than the needle narrowed: `strategy` is an
	// arbitrary caller-supplied string, and asserting it INTO the domain union
	// just to satisfy `.includes` would claim a fact we are still asking about.
	return (CONTROLLER_OWNED_STRATEGIES as readonly string[]).includes(strategy);
}

/**
 * Do two providers carry the same mail at the same time on any of these routes? A
 * fallback does not count: it only takes over, so nothing measures one against the
 * other. Mirrors `SPLIT_STRATEGIES` in `delivery/relayConfiguration.ts`.
 */
export function sharesMailBetweenProviders(
	routes: readonly { readonly strategy: string }[]
): boolean {
	return routes.some(
		({ strategy }) => strategy === 'workload_split' || strategy === 'adaptive_mix'
	);
}

/**
 * Label for any strategy, pickable or not — an i18n key, because this module is
 * a pure definition set; the screen rendering it runs the value through `t()`.
 */
export const PROVIDER_ROUTE_STRATEGY_LABELS: Record<ProviderRouteStrategy, string> = {
	single: 'shared.providerRouteOptions.strategies.single.label',
	priority_failover: 'shared.providerRouteOptions.strategies.priorityFailover.label',
	workload_split: 'shared.providerRouteOptions.strategies.workloadSplit.label',
	adaptive_mix: 'shared.providerRouteOptions.strategies.adaptiveMix.label',
};

/**
 * Label for a strategy string that arrived from the server, which may name a
 * kind this build does not know yet. The lookup is widened to `string` keys so
 * the miss is TYPED as a miss and the fallback branch is reachable — indexing
 * the `Record<ProviderRouteStrategy, string>` through a cast would type the
 * result as `string` and make the fallback dead per the type while still being
 * the only thing handling an unrecognised kind.
 */
export function strategyLabelFor(strategy: string): string {
	const labels: Readonly<Record<string, string>> = PROVIDER_ROUTE_STRATEGY_LABELS;
	// Own keys only: a server-supplied string that happens to name something on
	// Object.prototype ('toString', 'constructor') is a MISS, and returning the
	// inherited value would render a function where a label belongs.
	const label = Object.hasOwn(labels, strategy) ? labels[strategy] : undefined;
	return label ?? strategy;
}

export const PROVIDER_ROUTE_MESSAGE_TYPES: {
	value: ProviderRouteMessageType;
	label: string;
	description: string;
	icon: IconComponent;
}[] = [
	{
		value: 'transactional',
		label: 'shared.providerRouteOptions.messageTypes.transactional.label',
		description: 'shared.providerRouteOptions.messageTypes.transactional.description',
		icon: MailCheckIcon,
	},
	{
		value: 'campaign',
		label: 'shared.providerRouteOptions.messageTypes.campaign.label',
		description: 'shared.providerRouteOptions.messageTypes.campaign.description',
		icon: MegaphoneIcon,
	},
	{
		value: 'automation',
		label: 'shared.providerRouteOptions.messageTypes.automation.label',
		description: 'shared.providerRouteOptions.messageTypes.automation.description',
		icon: WorkflowIcon,
	},
];

/** The operator-selectable strategies. Controller-owned kinds are excluded. */
export const PROVIDER_ROUTE_STRATEGIES: {
	value: ProviderRouteStrategy;
	label: string;
	description: string;
}[] = [
	{
		value: 'single',
		label: PROVIDER_ROUTE_STRATEGY_LABELS.single,
		description: 'shared.providerRouteOptions.strategies.single.description',
	},
	{
		value: 'priority_failover',
		label: PROVIDER_ROUTE_STRATEGY_LABELS.priority_failover,
		description: 'shared.providerRouteOptions.strategies.priorityFailover.description',
	},
	{
		value: 'workload_split',
		label: PROVIDER_ROUTE_STRATEGY_LABELS.workload_split,
		description: 'shared.providerRouteOptions.strategies.workloadSplit.description',
	},
];
