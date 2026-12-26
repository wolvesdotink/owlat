/**
 * The batch transport reads a request's result only from its own record:
 * an expired or cancelled batch whose output has no
 * line, or a malformed one, for the request is `missing` (billing unknown, so
 * it is charged in full), on both providers. Only the request's own unrun or
 * error record releases its hold.
 */

import { describe, expect, it, vi } from 'vitest';
import { batchTransport } from '../transport';

const json = (value: unknown) =>
	new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

function openai(status: string, files: { output?: string; errors?: string }) {
	const fetchFn = vi.fn(async (url: string) => {
		if (url.endsWith('/batches/b1')) {
			return json({
				id: 'b1',
				status,
				...(files.output === undefined ? {} : { output_file_id: 'f-out' }),
				...(files.errors === undefined ? {} : { error_file_id: 'f-err' }),
			});
		}
		if (url.endsWith('/files/f-out/content')) return new Response(files.output ?? '');
		if (url.endsWith('/files/f-err/content')) return new Response(files.errors ?? '');
		throw new Error(`unexpected ${url}`);
	});
	return batchTransport('openai-native', 'sk-test', fetchFn);
}

function anthropic(results: string) {
	const fetchFn = vi.fn(async (url: string) => {
		if (url.endsWith('/messages/batches/b1')) return json({ id: 'b1', processing_status: 'ended' });
		if (url.endsWith('/messages/batches/b1/results')) return new Response(results);
		throw new Error(`unexpected ${url}`);
	});
	return batchTransport('anthropic-native', 'sk-ant-test', fetchFn);
}

async function resultOf(transport: ReturnType<typeof batchTransport>) {
	const state = await transport.state('b1');
	if (state.state !== 'ended') throw new Error('not ended');
	return transport.result('b1', state, 'req-1');
}

describe('a request without its own record is missing, not unbilled', () => {
	it.each(['expired', 'cancelled'])('OpenAI, a %s batch with no output at all', async (status) => {
		expect(await resultOf(openai(status, {}))).toEqual({ kind: 'missing' });
	});

	it('OpenAI: the request’s own unrun record is definite', async () => {
		const errors = `${JSON.stringify({ custom_id: 'req-1', response: null, error: { code: 'batch_expired' } })}\n`;
		expect(await resultOf(openai('expired', { errors }))).toEqual({ kind: 'expired' });
	});

	it('Anthropic: the request’s own canceled record is definite', async () => {
		const results = `${JSON.stringify({ custom_id: 'req-1', result: { type: 'canceled' } })}\n`;
		expect(await resultOf(anthropic(results))).toEqual({ kind: 'canceled' });
	});
});

describe('a create reply without a readable batch id is an uncertain submission', () => {
	const anthropicRequest = {
		url: 'https://api.anthropic.com/v1/messages',
		body: { model: 'claude-test', max_tokens: 1, messages: [] },
	};
	const openaiRequest = {
		url: 'https://api.openai.com/v1/chat/completions',
		body: { model: 'gpt-test', messages: [] },
	};

	it.each([
		['a numeric id', { id: 7 }],
		['null', null],
		['a list', [{ id: 'b1' }]],
	])('Anthropic: %s may still have created a batch', async (_label, reply) => {
		const fetchFn = vi.fn(async () => json(reply));
		const transport = batchTransport('anthropic-native', 'sk-ant-test', fetchFn);

		const failure = await transport.submit('req-1', anthropicRequest).catch((error) => error);
		expect(failure).toMatchObject({ name: 'BatchSubmitError', isDefinite: false });
	});

	it('OpenAI: a create reply without an id keeps the uploaded file and is not definite', async () => {
		const fetchFn = vi.fn(async (url: string) => {
			if (url.endsWith('/files')) return json({ id: 'file-1' });
			if (url.endsWith('/batches')) return json({ id: 42 });
			throw new Error(`unexpected ${url}`);
		});
		const transport = batchTransport('openai-native', 'sk-test', fetchFn);

		const failure = await transport.submit('req-1', openaiRequest).catch((error) => error);
		expect(failure).toMatchObject({ name: 'BatchSubmitError', isDefinite: false });
		// Only a definite refusal deletes the file: this batch may exist and read it.
		expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
			'https://api.openai.com/v1/files',
			'https://api.openai.com/v1/batches',
		]);
	});

	it('OpenAI: an upload reply without an id is definite (a file bills nothing)', async () => {
		const fetchFn = vi.fn(async () => json({ id: null }));
		const transport = batchTransport('openai-native', 'sk-test', fetchFn);

		const failure = await transport.submit('req-1', openaiRequest).catch((error) => error);
		expect(failure).toMatchObject({ name: 'BatchSubmitError', isDefinite: true });
	});
});
