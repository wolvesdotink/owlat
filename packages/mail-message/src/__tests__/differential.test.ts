/**
 * The parse-side differential harness — the reviewable heart of piece P3.
 *
 * For every raw fixture we parse the SAME bytes twice: once with mailparser's
 * `simpleParser` (the library `parseMessage` replaces on the inbound path), once
 * with our `parseMessage`. We then assert EQUALITY OF EVERY CONSUMED FIELD — the
 * exact subset the six inbound consumers (mail-sync ingest, the bounce parser /
 * FBL processor / route resolver / attachment stager, and the inbound forwarder)
 * read off the parsed object: subject, message-id / in-reply-to (brackets kept),
 * references (dual shape), date, the address headers (name + address, groups
 * recursed), text, the `html | false` sentinel, the attachment set in document
 * order, and the structured `Content-Type` signal.
 *
 * Because we compare mailparser(raw) against parseMessage(raw), any normalization
 * mailparser applies is applied to both projections identically — only a genuine
 * divergence in a consumed field can fail an assertion (divergences must be 0).
 *
 * mailparser survives ONLY as a devDependency of this differential (the oracle),
 * never as a runtime dependency of the package.
 */

import { describe, it, expect } from 'vitest';
import { simpleParser } from 'mailparser';
import { parseMessage, type ParsedHeaderValue } from '../parse/index';
import { RAW_FIXTURES, HOSTILE_FIXTURES } from './fixtures/rawCorpus';
import { addrList, project } from './helpers/projection';

describe('parseMessage differential parity vs mailparser simpleParser', () => {
	it.each(RAW_FIXTURES.map((fixture) => [fixture.name, fixture] as const))(
		'matches mailparser on every consumed field: %s',
		async (_name, fixture) => {
			const raw = Buffer.from(fixture.raw, 'binary');
			const theirs = await simpleParser(raw);
			const ours = parseMessage(raw);

			const theirProjection = project(theirs, (name) => theirs.headers.get(name));
			const ourProjection = project(ours, (name: string): ParsedHeaderValue | undefined =>
				ours.headers.get(name)
			);

			expect(ourProjection).toEqual(theirProjection);
		}
	);
});

/**
 * The P2 hostile corpus, restricted to the consumed-field subset with a defined
 * contract (see `HOSTILE_FIXTURES`' header for the signed-off exclusion of the
 * classes with no shared oracle projection). These MUST still match mailparser
 * on every consumed field — the same equality bar as the well-formed corpus.
 */
describe('parseMessage differential parity vs mailparser on the P2 hostile corpus', () => {
	it.each(HOSTILE_FIXTURES.map((fixture) => [fixture.name, fixture] as const))(
		'matches mailparser on every consumed field: %s',
		async (_name, fixture) => {
			const raw = Buffer.from(fixture.raw, 'binary');
			const theirs = await simpleParser(raw);
			const ours = parseMessage(raw);

			const theirProjection = project(theirs, (name) => theirs.headers.get(name));
			const ourProjection = project(ours, (name: string): ParsedHeaderValue | undefined =>
				ours.headers.get(name)
			);

			expect(ourProjection).toEqual(theirProjection);
		}
	);
});

/**
 * SingleKeys parity: mailparser treats `from`/`sender`/`reply-to` (and
 * `return-path`) as `singleKeys` — a repeated occurrence collapses to the LAST
 * instance (`mail-parser.js`: `headers.set(key, value[value.length - 1])`), never
 * an array. `parseMessage` must mirror that so a (malformed) repeated `From:` /
 * `Reply-To:` projects identically on both stacks — otherwise the mail-sync
 * ingest cutover would ship an array the oracle never produced. `to`/`cc`/`bcc`
 * are NOT singleKeys and keep accumulating; that split is unchanged.
 */
describe('parseMessage matches mailparser singleKeys collapse on repeated address headers', () => {
	const build = (headers: string[]): Buffer =>
		Buffer.from(
			[...headers, 'Subject: dup', 'Message-ID: <dup@example.com>', '', 'Body.', ''].join('\r\n'),
			'binary'
		);

	it('collapses a repeated From: to the last instance (vs mailparser)', async () => {
		const raw = build([
			'From: First <first@example.org>',
			'From: Second <second@example.org>',
			'To: Bob <bob@example.com>',
		]);
		const theirs = await simpleParser(raw);
		const ours = parseMessage(raw);

		expect(addrList(ours.from)).toEqual(addrList(theirs.from));
		expect(addrList(ours.from)).toEqual([{ name: 'Second', address: 'second@example.org' }]);
		expect(Array.isArray(ours.from)).toBe(false);
		// Preserve multiplicity separately so security consumers (DMARC) can reject
		// the malformed repeated singleton even though the compatibility field is collapsed.
		expect(ours.headerCounts.get('from')).toBe(2);
	});

	it('collapses a repeated Reply-To: to the last instance (vs mailparser)', async () => {
		const raw = build([
			'From: Alice <alice@example.com>',
			'Reply-To: Amy <amy@example.com>',
			'Reply-To: ben@example.org',
			'To: Bob <bob@example.com>',
		]);
		const theirs = await simpleParser(raw);
		const ours = parseMessage(raw);

		expect(addrList(ours.replyTo)).toEqual(addrList(theirs.replyTo));
		expect(addrList(ours.replyTo)).toEqual([{ name: '', address: 'ben@example.org' }]);
		expect(Array.isArray(ours.replyTo)).toBe(false);
	});
});
