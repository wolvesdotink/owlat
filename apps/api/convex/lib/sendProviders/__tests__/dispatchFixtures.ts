import { SESClient } from '@aws-sdk/client-ses';
import { vi } from 'vitest';
import type { sendProviderDispatch } from '../dispatch';

export interface ScheduledCall {
	readonly args: Record<string, unknown>;
}

/**
 * The action context `sendProviderDispatch` needs and nothing more: a
 * `runMutation` that reports success and a scheduler whose `runAfter` calls
 * land in `scheduled`, so a suite can read back what the dispatch queued.
 */
export function fakeDispatchCtx(
	scheduled: ScheduledCall[] = []
): Parameters<typeof sendProviderDispatch>[0] {
	return {
		runMutation: vi.fn(async () => true),
		scheduler: {
			runAfter: vi.fn(async (_delay: number, _ref: unknown, args: Record<string, unknown>) => {
				scheduled.push({ args });
			}),
		},
	} as unknown as Parameters<typeof sendProviderDispatch>[0];
}

/**
 * Run the real SES client over scripted wire answers, one per HTTP request. An
 * answer that throws is a request that ended without one. The SDK's own retries
 * stay in place, so the returned mock counts what reached the wire.
 */
export function scriptSesWire(...answers: ReadonlyArray<() => unknown>) {
	// The SDK's backoff is a random share of its ceiling, so this makes it none.
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const handle = vi.fn(async () => {
		const answer = answers[Math.min(handle.mock.calls.length, answers.length) - 1]!;
		return answer();
	});
	const realSend = SESClient.prototype.send as (command: never) => Promise<unknown>;
	vi.spyOn(SESClient.prototype, 'send').mockImplementation(function (
		this: SESClient,
		command: never
	) {
		this.config.requestHandler = { handle } as never;
		return realSend.call(this, command) as never;
	} as never);
	return handle;
}
