import { describe, expect, it, vi } from 'vitest';
import { parsePluginId, pluginNamespacedKind } from '@owlat/plugin-kit';
import { createHostedSendProvider, parseHostedSendTransportModule } from '../pluginProvider';
import { EmailErrorCode } from '../types';
import type { SendTransportRecord } from '../transports';

const kind = pluginNamespacedKind(parsePluginId('mail-pack'), 'postmark');
const transport: SendTransportRecord = Object.freeze({
	id: kind,
	kind,
	instanceKey: null,
	label: 'Postmark',
	requiredEnvVars: [],
	pluginId: parsePluginId('mail-pack'),
});
const params = {
	to: 'to@example.com',
	from: 'from@example.com',
	subject: 'Subject',
	html: '<p>Hello</p>',
};

describe('bundled plugin send transport boundary', () => {
	it('parses extras, performs one attempt, and normalizes a success', async () => {
		const parseExtras = vi.fn((input: unknown) => ({ token: String(input) }));
		const send = vi.fn(async () => ({ success: true as const, id: 'provider-id' }));
		const provider = createHostedSendProvider(kind, [10], { parseExtras, send });

		await expect(provider.sendEmail(transport, params, 'opaque')).resolves.toEqual({
			success: true,
			id: 'provider-id',
		});
		expect(parseExtras).toHaveBeenCalledWith('opaque');
		expect(send).toHaveBeenCalledOnce();
		// The third argument is this instance's resolved configuration (the seams
		// plan's P3.1). This transport declares none, so it is the empty record for
		// the default instance — see `pluginCapabilityParity.test.ts` for the
		// resolution rules a transport that declares variables gets.
		expect(send).toHaveBeenCalledWith(params, { token: 'opaque' }, { instanceKey: null, env: {} });
	});

	it('hands the module a quoted display name and a punycode domain', async () => {
		const send = vi.fn(async () => ({ success: true as const, id: 'provider-id' }));
		const provider = createHostedSendProvider(kind, [], { parseExtras: () => ({}), send });
		await provider.sendEmail(transport, { ...params, from: 'Acme, Inc. <a@bücher.example>' });
		expect(send).toHaveBeenCalledWith(
			{ ...params, from: '"Acme, Inc." <a@xn--bcher-kva.example>' },
			{},
			{ instanceKey: null, env: {} }
		);
	});

	it('takes only a throttle as proof that the relay kept no copy', async () => {
		const attempt = async (code: string) =>
			await createHostedSendProvider(kind, [], {
				parseExtras: () => undefined,
				send: async () => ({ success: false, code }),
			}).sendEmail(transport, params);

		expect(await attempt('rate_limited')).toMatchObject({ notAccepted: true });
		// Covers any 5xx a module met, a gateway's included.
		expect(await attempt('temporary_failure')).not.toHaveProperty('notAccepted');
	});

	it.each([
		['rate_limited', EmailErrorCode.RATE_LIMIT],
		['temporary_failure', EmailErrorCode.AMBIGUOUS_TIMEOUT],
		['ambiguous_timeout', EmailErrorCode.AMBIGUOUS_TIMEOUT],
		['invalid_recipient', EmailErrorCode.INVALID_RECIPIENT],
		['invalid_sender', EmailErrorCode.INVALID_SENDER],
		['authentication_failed', EmailErrorCode.AUTH_FAILED],
		['content_rejected', EmailErrorCode.CONTENT_REJECTED],
		['unknown', EmailErrorCode.UNKNOWN],
	] as const)('maps %s to the host error taxonomy', async (code, errorCode) => {
		const provider = createHostedSendProvider(kind, [], {
			parseExtras: () => undefined,
			send: async () => ({ success: false, code }),
		});
		await expect(provider.sendEmail(transport, params)).resolves.toMatchObject({
			success: false,
			errorCode,
			errorMessage: 'Bundled send transport failed',
		});
	});

	it('fails closed without leaking parser, adapter, or malformed-result errors', async () => {
		for (const module of [
			{
				parseExtras: () => {
					throw new Error('secret parser detail');
				},
				send: vi.fn(),
			},
			{
				parseExtras: () => undefined,
				send: async () => {
					throw new Error('secret API key');
				},
			},
			{ parseExtras: () => undefined, send: async () => ({ success: true, id: '' }) },
			{ parseExtras: () => undefined, send: async () => ({ success: false, code: 'invented' }) },
		]) {
			const provider = createHostedSendProvider(kind, [], module);
			await expect(provider.sendEmail(transport, params)).resolves.toEqual({
				success: false,
				errorCode: EmailErrorCode.UNKNOWN,
				errorMessage: 'Bundled send transport failed',
			});
		}
	});

	it('rejects accessors, inherited objects, and surplus module surface without invoking getters', () => {
		let getterReads = 0;
		const accessor = Object.defineProperty({ send: vi.fn() }, 'parseExtras', {
			enumerable: true,
			get() {
				getterReads += 1;
				return vi.fn();
			},
		});
		expect(() => parseHostedSendTransportModule(accessor)).toThrow();
		expect(() =>
			parseHostedSendTransportModule({ parseExtras: vi.fn(), send: vi.fn(), secret: 'x' })
		).toThrow();
		expect(() =>
			parseHostedSendTransportModule(
				Object.assign(Object.create({ inherited: true }), {
					parseExtras: vi.fn(),
					send: vi.fn(),
				})
			)
		).toThrow();
		expect(getterReads).toBe(0);
	});
});
