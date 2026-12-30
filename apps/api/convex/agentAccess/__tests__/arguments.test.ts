import { describe, expect, it } from 'vitest';
import { argumentsSchema, checkArguments, type ObjectValidator } from '../arguments';
import { adminOperations } from '../operations';

const argsOf = (name: string): ObjectValidator => {
	const operation = adminOperations().get(name);
	if (!operation) throw new Error(`no operation ${name}`);
	return operation.args;
};
const problem = (name: string, args: Record<string, unknown>) => {
	const checked = checkArguments(argsOf(name), args);
	return checked.ok ? null : checked.message;
};

describe('argumentsSchema', () => {
	it('describes optional fields, choices and lists', () => {
		expect(argumentsSchema(argsOf('webhooks.endpoints.create'))).toMatchObject({
			type: 'object',
			required: ['name', 'url', 'events'],
			additionalProperties: false,
			properties: {
				name: { type: 'string' },
				events: { type: 'array', items: { enum: expect.arrayContaining(['email.sent']) } },
			},
		});
	});

	it('lets an agent leave the page out', () => {
		const schema = argumentsSchema(argsOf('segments.list'));
		expect(schema['required']).toBeUndefined();
		expect(schema['properties']).toHaveProperty('paginationOpts.properties.cursor');
	});

	it('describes the arguments of every operation', () => {
		for (const operation of adminOperations().values()) {
			expect(JSON.stringify(argumentsSchema(operation.args)), operation.name).not.toContain(
				'"items":{}'
			);
		}
	});
});

describe('checkArguments', () => {
	it('names what is missing, unknown or of the wrong type', () => {
		const name = 'domains.set_dmarc_policy';
		expect(problem(name, { policy: 'none' })).toBe('domainId is required.');
		expect(problem(name, { domainId: 'd', policy: 'none', x: 1 })).toContain('Unknown argument: x');
		expect(problem(name, { domainId: 1, policy: 'none' })).toBe(
			'domainId must be an id from domains.'
		);
		expect(problem(name, { domainId: 'd', policy: 'maybe' })).toBe(
			'policy must be one of "none", "quarantine", "reject".'
		);
		expect(problem(name, { domainId: 'd', policy: 'none', pct: 50 })).toBeNull();
	});

	it('refuses a name every object inherits', () => {
		expect(problem('workspaces.settings.get', { constructor: 1 })).toContain('Unknown argument');
	});

	it('looks into lists and records', () => {
		expect(
			problem('webhooks.endpoints.create', { name: 'n', url: 'u', events: ['email.sent', 'nope'] })
		).toContain('events[1]');
		expect(problem('delivery.change_transport', { providerEnv: { EMAIL_PROVIDER: 1 } })).toBe(
			'providerEnv.EMAIL_PROVIDER must be a string.'
		);
	});

	it('never repeats a value, which can be a secret', () => {
		const message = problem('ai_routing.provider_config_actions.save_config', {
			languageProviderKind: 's3cr3t',
		});
		expect(message).toContain('languageProviderKind must be');
		expect(message).not.toContain('s3cr3t');
	});

	it('fills in the first page and bounds its size', () => {
		expect(checkArguments(argsOf('segments.list'), {})).toEqual({
			ok: true,
			args: { paginationOpts: { numItems: 50, cursor: null } },
		});
		expect(
			problem('segments.list', { paginationOpts: { numItems: 5000, cursor: null } })
		).toContain('between 1 and 200');
	});
});
