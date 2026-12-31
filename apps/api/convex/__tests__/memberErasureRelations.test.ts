import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { tables as betterAuthTables } from '../betterAuth/schema';
import {
	DESCENDANT_RELATIONS,
	IDENTITY_TABLES,
	MEMBER_REFERENCE_FIELD,
	MEMBER_RELATIONS,
	tablesErasureDeletesFrom,
} from '../auth/erasure/relations';
import { THREAD_BRIEF_TABLES } from '../lib/tableGroups';
import { referencesTo, schemaFields } from './helpers/schemaFields';

/**
 * Schema coverage gate for the member erasure relation registry
 * (`auth/erasure/relations.ts` + `descendantRelations.ts`). A new field that
 * names a user, a new table under a mailbox, a new reference to anything the
 * erasure deletes, or a new BetterAuth table fails here until it declares
 * what erasing an account does to it — the handwritten walker had silently
 * fallen behind the schema (assistant transcripts and archive uploads
 * survived a "completed" erasure).
 */

const erasureSource = [
	'addressBookPhases',
	'aliasPhases',
	'capturedFilePhases',
	'identityPhases',
	'mailboxPhases',
	'memberPhases',
	'phaseKit',
	'phases',
	'threadBriefPhases',
]
	.map((file) => readFileSync(join(__dirname, '..', 'auth', 'erasure', `${file}.ts`), 'utf8'))
	// The arrival tables' mailbox readers, spread into the `mailboxRecords` phase.
	.concat(readFileSync(join(__dirname, '..', 'mail', 'arrival', 'mailboxRows.ts'), 'utf8'))
	// The mailbox's jobs and records, shared with the purge of a connected mailbox.
	.concat(readFileSync(join(__dirname, '..', 'mail', 'mailboxRecordRows.ts'), 'utf8'))
	.join('\n');

/**
 * Tables whose rows the erasure deletes through a shared helper rather than a
 * query of its own (message bodies and counters with their message/mailbox,
 * cached tokens with their account, the deletion-record plumbing).
 */
const DELETED_BY_HELPER = new Set([
	'mailMessageBodies',
	'mailboxUsage',
	'counterScopes',
	// dropFolderMembership, and deleteMessageRowAndBlobs as each message goes.
	'mailFolderMembership',
	'mailFolderUidBlocks',
	// deleteLabelMembershipState, and deleteMessageRowAndBlobs as each message goes.
	'mailLabelMembership',
	'mailLabelMessages',
	'externalMailAccessTokens',
	'userProfiles',
	'memberErasureJobs',
	'userOnboarding',
	'sendReadyNotices',
	'platformAdmins',
	// memberMcpClientRanges (mcp/erasure.ts), drained by eraseMemberRecords.
	'mcpPendingActions',
	'mcpOperations',
	'mcpClientActivity',
	'mcpClients',
	// The thread brief rows of a personal thread: drainThreadBrief, through the
	// per-thread ranges of mail/interpret/purgeRows.ts (purge jobs, purgeThread.ts).
	...THREAD_BRIEF_TABLES,
]);

describe('member erasure relation registry', () => {
	it('declares a policy for every field in the schema that names a user', () => {
		const declared = MEMBER_RELATIONS.map((r) => `${r.table}.${r.field}`).sort();
		const named = schemaFields(
			(validator, leaf) => validator.kind === 'string' && MEMBER_REFERENCE_FIELD.test(leaf)
		);
		expect(declared).toEqual(named);
	});

	it('declares a policy for every reference to a table the erasure deletes from', () => {
		const parents = tablesErasureDeletesFrom();
		expect(parents.has('mailboxes')).toBe(true);
		for (const parent of parents) {
			const declared = DESCENDANT_RELATIONS.filter((r) => r.parent === parent)
				.map((r) => `${r.table}.${r.field}`)
				.sort();
			expect(declared, `descendants of ${parent}`).toEqual(referencesTo(parent));
		}
	});

	it('declares no descendant of a table the erasure never deletes from', () => {
		const parents = tablesErasureDeletesFrom();
		for (const relation of DESCENDANT_RELATIONS) {
			expect(parents.has(relation.parent), `${relation.parent} is not deleted`).toBe(true);
		}
	});

	it('declares every BetterAuth component table', () => {
		expect(Object.keys(IDENTITY_TABLES).sort()).toEqual(Object.keys(betterAuthTables).sort());
		for (const table of ['user', 'session', 'account', 'passkey', 'twoFactor'] as const) {
			expect(IDENTITY_TABLES[table].action).toBe('delete');
		}
	});

	it('covers Answer mode: ask sessions everywhere, a personal thread’s catch-up cards', () => {
		const actionOf = (table: string, field: string) =>
			[...MEMBER_RELATIONS, ...DESCENDANT_RELATIONS].find(
				(r) => r.table === table && r.field === field
			)?.action;
		expect(actionOf('answerAskSessions', 'ownerId')).toBe('delete');
		expect(actionOf('answerAskSessions', 'target.draftId')).toBe('delete');
		expect(actionOf('threadCatchUps', 'mailThreadId')).toBe('delete');
	});

	it('has a phase that reads every table it declares deleted', () => {
		for (const table of tablesErasureDeletesFrom()) {
			if (DELETED_BY_HELPER.has(table)) continue;
			expect(erasureSource, `no erasure phase queries ${table}`).toContain(`'${table}'`);
		}
	});

	it('gives every relation a reason', () => {
		for (const relation of [...MEMBER_RELATIONS, ...DESCENDANT_RELATIONS]) {
			expect(relation.why.trim().length, `${relation.table}.${relation.field}`).toBeGreaterThan(0);
		}
		for (const [table, entry] of Object.entries(IDENTITY_TABLES)) {
			expect(entry.why.trim().length, table).toBeGreaterThan(0);
		}
	});
});
