/** The workspace MCP server through the real router: an API key drives the public API's tools. */

import { describe, expect, it } from 'vitest';
import { PUBLIC_OPERATIONS } from '@owlat/public-contract/schemas';
import { seedKey, setupTest, text, type T } from '../../publicApi/__tests__/helpers.testlib';
import { BLOCK_TYPES, blockTypeSchema, toolName, workspaceToolsFor } from '../workspaceTools';

async function rpc(
	t: T,
	key: string | null,
	method: string,
	params: Record<string, unknown> = {},
	headers: Record<string, string> = {}
) {
	const response = await t.fetch('/mcp/workspace', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(key ? { Authorization: `Bearer ${key}` } : {}),
			...headers,
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	return { status: response.status, body: await response.json(), headers: response.headers };
}

const callTool = async (t: T, key: string, name: string, args: Record<string, unknown> = {}) =>
	(await rpc(t, key, 'tools/call', { name, arguments: args })).body;

const TEMPLATE_SCOPES = ['templates:read', 'templates:write'];
const ALL_SCOPES = PUBLIC_OPERATIONS.flatMap((operation) =>
	operation.scope === null ? [] : [operation.scope]
);

describe('connecting', () => {
	it('answers initialize with the version the client asked for', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		const { body } = await rpc(t, key, 'initialize', { protocolVersion: '2025-06-18' });
		expect(body.result).toMatchObject({
			protocolVersion: '2025-06-18',
			serverInfo: { name: 'owlat-workspace' },
		});
	});

	it('refuses a missing or unknown key, and a web page', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		const missing = await rpc(t, null, 'tools/list');
		expect(missing.status).toBe(401);
		expect(missing.headers.get('WWW-Authenticate')).toContain('Bearer');
		expect((await rpc(t, `lm_live_${'z'.repeat(40)}`, 'tools/list')).status).toBe(401);
		const page = await rpc(t, key, 'tools/list', {}, { Origin: 'https://evil.example' });
		expect(page.status).toBe(403);
	});
});

describe('the tool catalog', () => {
	it('shows a key the tools its scopes allow', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		const { body } = await rpc(t, key, 'tools/list');
		const names = body.result.tools.map((tool: { name: string }) => tool.name);
		expect(names).toContain('edit_template_blocks');
		expect(names).toContain('get_block_schema');
		expect(names).not.toContain('publish_template');
		expect(names).not.toContain('send_transactional');
	});

	it('has one tool per keyed operation, with no argument named twice', () => {
		const tools = new Map(workspaceToolsFor(ALL_SCOPES).map((tool) => [tool.name, tool]));
		for (const operation of PUBLIC_OPERATIONS) {
			if (operation.scope === null) continue;
			const tool = tools.get(toolName(operation.operationId));
			expect(tool, operation.operationId).toBeDefined();
			// The flat arguments carry one value per name. Only a body field that must
			// repeat the path (the slug of a PUT) may share one.
			const taken = [...operation.pathParameters, ...operation.queryParameters].map(
				(parameter) => parameter.name
			);
			const bodyFields = operation.request
				? Object.keys((operation.request.schema as unknown as { shape: object }).shape ?? {})
				: [];
			expect(
				taken.filter((name) => bodyFields.includes(name)),
				operation.operationId
			).toEqual(operation.operationId === 'putTransactionalEmail' ? ['slug'] : []);
			expect(JSON.stringify(tool)).not.toContain('"$ref"');
		}
		expect(tools.size).toBe(
			PUBLIC_OPERATIONS.filter((operation) => operation.scope !== null).length + 1
		);
	});

	it('describes every block type with every definition it refers to', () => {
		for (const type of BLOCK_TYPES) {
			const schema = blockTypeSchema(type);
			expect(schema, type).not.toBeNull();
			const definitions = Object.keys(schema!['$defs'] as object);
			for (const [, name] of JSON.stringify(schema).matchAll(/"#\/\$defs\/(\w+)"/g)) {
				if (!name!.endsWith('Block')) expect(definitions).toContain(name);
			}
		}
		expect(blockTypeSchema('nope')).toBeNull();
	});
});

describe('calling tools', () => {
	it('creates a template, edits one block and reads it back', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		const created = await callTool(t, key, 'create_template', {
			name: 'From an agent',
			blocks: [text('intro', '<p>Hello</p>')],
		});
		expect(created.result.isError, JSON.stringify(created)).toBe(false);
		const { template } = created.result.structuredContent.data;
		const edit = {
			id: template.id,
			ifMatch: template.revision,
			operations: [{ op: 'update', blockId: 'intro', content: { html: '<p>Changed</p>' } }],
		};
		expect((await callTool(t, key, 'edit_template_blocks', edit)).result.isError).toBe(false);
		const read = await callTool(t, key, 'get_template', { id: template.id });
		expect(read.result.structuredContent.data.blocks[0].content.html).toContain('Changed');

		// The same revision again: someone, here the agent itself, changed it since.
		const stale = await callTool(t, key, 'edit_template_blocks', edit);
		expect(stale.result.isError).toBe(true);
		expect(stale.result.content[0].text).toContain('revision_mismatch');
	});

	it('tells the model which scope a refused call needs', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		const { result } = await callTool(t, key, 'publish_template', { id: 'abc' });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('templates:publish');
	});

	it('refuses a missing path argument and one a read does not take', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		for (const [name, args, message] of [
			['get_template', {}, 'id is required'],
			['get_template', { id: '..' }, 'id is required'],
			['list_templates', { status: 'draft' }, 'Unknown argument: status'],
		] as const) {
			const { result } = await callTool(t, key, name, args);
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain(message);
		}
	});

	it('answers an unknown tool and an unknown method as protocol errors', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, TEMPLATE_SCOPES);
		expect((await callTool(t, key, 'drop_tables')).error.code).toBe(-32602);
		expect((await rpc(t, key, 'resources/list')).body.error.code).toBe(-32601);
	});
});
