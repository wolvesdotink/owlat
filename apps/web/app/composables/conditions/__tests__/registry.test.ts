import { describe, it, expect } from 'vitest';
import { conditionEditorModuleFor, listConditionEditorModules } from '../index';

describe('Condition editor module registry', () => {
	it('conditionEditorModuleFor narrows to the requested kind', () => {
		expect(conditionEditorModuleFor('contact_property').kind).toBe('contact_property');
		expect(conditionEditorModuleFor('email_activity').kind).toBe('email_activity');
		expect(conditionEditorModuleFor('topic_membership').kind).toBe('topic_membership');
	});

	it('listConditionEditorModules iterates the registry', () => {
		const list = listConditionEditorModules();
		expect(list).toHaveLength(3);
		expect(list.map((m) => m.kind).sort()).toEqual([
			'contact_property',
			'email_activity',
			'topic_membership',
		]);
	});
});
