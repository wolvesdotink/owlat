import { describe, expect, it } from 'vitest';
import { composeBundledAgentSteps, composeBundledPlugins } from '@owlat/plugin-host';
import {
	PLUGIN_AGENT_STEP_CAPABILITY,
	PLUGIN_AUTOMATION_CONDITION_CAPABILITY,
	PLUGIN_AUTOMATION_STEP_CAPABILITY,
	PLUGIN_AUTOMATION_TRIGGER_CAPABILITY,
	PLUGIN_DRAFT_STRATEGY_CAPABILITY,
	PLUGIN_NAV_ITEM_CAPABILITY,
	PLUGIN_SETTINGS_PANEL_CAPABILITY,
	PLUGIN_WEBHOOK_EVENT_CAPABILITY,
} from '@owlat/plugin-kit';
import { escalationGuardPlugin } from '../manifest';

const PACKAGE_NAME = '@owlat/example-escalation-guard';

describe('escalation-guard manifest', () => {
	it('declares exactly the capabilities its contributions need', () => {
		expect([...escalationGuardPlugin.capabilities].sort()).toEqual(
			[
				PLUGIN_AGENT_STEP_CAPABILITY,
				PLUGIN_AUTOMATION_CONDITION_CAPABILITY,
				PLUGIN_AUTOMATION_STEP_CAPABILITY,
				PLUGIN_AUTOMATION_TRIGGER_CAPABILITY,
				PLUGIN_DRAFT_STRATEGY_CAPABILITY,
				PLUGIN_NAV_ITEM_CAPABILITY,
				PLUGIN_SETTINGS_PANEL_CAPABILITY,
				PLUGIN_WEBHOOK_EVENT_CAPABILITY,
				'llm:invoke',
			].sort()
		);
	});

	it('composes into the host agent pipeline at the after_draft placement', () => {
		const plugins = composeBundledPlugins([
			{ packageName: PACKAGE_NAME, manifest: escalationGuardPlugin },
		]);
		const steps = composeBundledAgentSteps(plugins);
		expect(steps).toHaveLength(1);
		expect(steps[0]?.kind).toBe('plugin.escalation-guard.escalation-check');
		expect(steps[0]?.placement).toBe('after_draft');
		expect(steps[0]?.continuationStatus).toBe('drafting');
	});
});
