import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Co-editing through the email editor bridge:
// the canvas follows the shared session, local edits go out as block
// operations, other people's edits come in through the builder's
// applyRemoteOps, and Save writes the session. Convex is replaced by a fake
// client and controllable query results.

vi.mock('@owlat/email-builder', () => ({
	provideEmailBuilderHandlers: vi.fn(),
}));
vi.mock('@owlat/api', () => ({
	api: {
		storage: { files: { generateUploadUrl: 'storage.files.generateUploadUrl' } },
		workspaces: { mediaAssets: { create: 'workspaces.mediaAssets.create' } },
		emailBlocks: { blocks: { create: 'emailBlocks.blocks.create' } },
		emailCoediting: {
			sessions: {
				get: 'sessions.get',
				open: 'sessions.open',
				applyOps: 'sessions.applyOps',
				reset: 'sessions.reset',
			},
			presence: { heartbeat: 'presence.heartbeat', leave: 'presence.leave', list: 'presence.list' },
			notices: { listForClient: 'notices.listForClient', dismiss: 'notices.dismiss' },
		},
	},
}));

import { ref, nextTick, onMounted, onUnmounted, type Ref } from 'vue';
import type { EditorBlock } from '@owlat/email-builder';
import { useEmailEditorBridge } from '../useEmailEditorBridge';
import { withSetup } from '~/__tests__/withSetup';

interface TemplateRow {
	_id: string;
	name: string;
	subject: string;
	content: string;
	plainTextOverride?: string;
	contentRevision?: number;
}

const text = (id: string, html: string) =>
	({ id, type: 'text', content: { html } }) as unknown as EditorBlock;

/**
 * Let `ms` of the co-edit timers (the send delay, retries, heartbeats) pass on
 * the fake clock, running whatever they start.
 */
const elapse = (ms: number) => vi.advanceTimersByTimeAsync(ms);

interface SessionRow {
	sessionId: string;
	version: number;
	savedVersion: number;
	baseRevision: number;
	content: string;
	fields: string;
}

function sessionRow(
	version: number,
	blocks: EditorBlock[],
	extra: Partial<SessionRow> = {}
): SessionRow {
	return {
		sessionId: 's1',
		version,
		savedVersion: 1,
		baseRevision: 2,
		content: JSON.stringify(blocks),
		fields: JSON.stringify({ name: 'Welcome', subject: 'Hello', plainTextOverride: '' }),
		...extra,
	};
}

let queries: Record<string, Ref<unknown>>;
let mutation: ReturnType<typeof vi.fn>;
let canManage: boolean;

beforeEach(() => {
	// Only the timers: presence rows and sessions keep reading the real date.
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
	queries = {
		'sessions.get': ref(undefined),
		'presence.list': ref({ now: Date.now(), people: [] }),
		'notices.listForClient': ref([]),
	};
	canManage = true;
	mutation = vi.fn(async (fn: string) => {
		if (fn === 'sessions.applyOps') return { version: 2 };
		if (fn === 'presence.heartbeat') return { isLeaseHeld: false, heldBy: null };
		return null;
	});
	// The suite's setup file installs these as globals; unstubAllGlobals drops them.
	vi.stubGlobal('onMounted', onMounted);
	vi.stubGlobal('onUnmounted', onUnmounted);
	vi.stubGlobal('useI18n', () => ({ t: (key: string) => key, locale: ref('en'), te: () => true }));
	vi.stubGlobal('useToast', () => ({ showToast: vi.fn() }));
	vi.stubGlobal('useBackendOperation', () => ({ run: vi.fn() }));
	vi.stubGlobal('usePermissions', () => ({ can: () => true }));
	vi.stubGlobal('useUnsavedChanges', () => ({
		showDialog: ref(false),
		confirmDiscard: vi.fn(),
		confirmSave: vi.fn(),
		cancelNavigation: vi.fn(),
		setHasChanges: vi.fn(),
	}));
	vi.stubGlobal('useKeyboardShortcuts', () => ({
		registerSaveShortcut: vi.fn(),
		unregisterShortcut: vi.fn(),
	}));
	vi.stubGlobal('useConvex', () => ({ mutation }));
	vi.stubGlobal('useConvexQuery', (fn: string, args: () => unknown) => ({
		data: computedQuery(fn, args),
	}));
	vi.stubGlobal('usePermissions', () => ({ can: () => canManage, isRoleLoading: ref(false) }));
	vi.stubGlobal('useOrganization', () => ({
		members: ref([
			{ userId: 'user-b', user: { name: 'Bea', email: 'bea@example.com', image: null } },
		]),
		hasResolvedMembers: ref(true),
		fetchMembers: vi.fn(),
	}));
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** A query result that is undefined while its args are 'skip'. */
function computedQuery(fn: string, args: () => unknown) {
	const data = queries[fn] ?? ref(undefined);
	return {
		get value() {
			return args() === 'skip' ? undefined : data.value;
		},
		__v_isRef: true,
	} as unknown as Ref<unknown>;
}

function setup() {
	const source = ref<TemplateRow | null>({
		_id: 't1',
		name: 'Welcome',
		subject: 'Hello',
		content: JSON.stringify([text('a', 'Alpha'), text('b', 'Beta')]),
		contentRevision: 2,
	});
	const plainTextOverride = ref('');
	const save = vi.fn(async () => 3);
	const { result: bridge, unmount } = withSetup(() =>
		useEmailEditorBridge({
			source,
			revision: (row) => row.contentRevision ?? 0,
			extraWatch: [plainTextOverride],
			coedit: {
				target: () => ({ type: 'emailTemplate', id: 't1' as never }),
				fields: { plainTextOverride: plainTextOverride as Ref<unknown> },
			},
			initialize: (row, ctx) => {
				ctx.name.value = row.name;
				ctx.subject.value = row.subject;
				ctx.blocks.value = JSON.parse(row.content) as EditorBlock[];
			},
			save,
		})
	);
	const builder = { loadState: vi.fn(), applyRemoteOps: vi.fn() };
	return { source, save, bridge, builder, unmount };
}

async function settle() {
	await nextTick();
	await nextTick();
}

describe('useEmailEditorBridge with co-editing', () => {
	it('joins the session and shows it instead of the row', async () => {
		const { bridge, unmount } = setup();
		await settle();
		expect(mutation).toHaveBeenCalledWith('sessions.open', {
			target: { type: 'emailTemplate', id: 't1' },
		});
		expect(bridge.isConnecting.value).toBe(true);

		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Shared A')]);
		await settle();
		expect(bridge.isConnecting.value).toBe(false);
		expect(bridge.blocks.value.map((b) => b.id)).toEqual(['a']);
		expect(bridge.hasChanges.value).toBe(false);
		unmount();
	});

	it.each([
		['content that is not JSON', { content: '[{' }],
		['content that is not a list', { content: '{"blocks":[]}' }],
		['a Block without an id', { content: JSON.stringify([{ type: 'text', content: {} }]) }],
		[
			'a Block with null content',
			{ content: JSON.stringify([{ id: 'x', type: 'text', content: null }]) },
		],
		['a Block without content', { content: JSON.stringify([{ id: 'x', type: 'text' }]) }],
		['fields that are not an object', { fields: '["Welcome"]' }],
		['a text field that is not a string', { fields: JSON.stringify({ plainTextOverride: {} }) }],
		['a subject that is not a string', { fields: JSON.stringify({ subject: 42 }) }],
		['attachments that are not a list', { fields: JSON.stringify({ attachments: 'a.pdf' }) }],
		[
			'an unsubscribe flag that is not a boolean',
			{ fields: JSON.stringify({ showUnsubscribe: 'yes' }) },
		],
	])('edits the classic way when the first session state has %s', async (_case, extra) => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Shared A')], extra);
		await settle();

		expect(bridge.isConnecting.value).toBe(false);
		// The row's content, not an empty canvas or the unreadable state.
		expect(bridge.blocks.value.map((b) => b.id)).toEqual(['a', 'b']);
		unmount();
	});

	it('shows a session whose fields include one this build does not know', async () => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Shared A')], {
			fields: JSON.stringify({ subject: 'Hello', plainTextOverride: 'Plain', futureField: 7 }),
		});
		await settle();

		expect(bridge.isConnecting.value).toBe(false);
		expect(bridge.blocks.value.map((b) => b.id)).toEqual(['a']);
		unmount();
	});

	it('keeps what it shows when a later session state is unreadable', async () => {
		const { bridge, builder, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')]);
		await settle();
		bridge.builderRef.value = builder;

		queries['sessions.get']!.value = sessionRow(2, [text('a', 'Alpha')], { content: 'null' });
		await settle();
		expect(bridge.blocks.value.map((b) => b.id)).toEqual(['a']);
		expect(builder.applyRemoteOps).not.toHaveBeenCalled();
		expect(builder.loadState).not.toHaveBeenCalled();

		// The next readable state is taken as usual.
		queries['sessions.get']!.value = sessionRow(3, [text('a', 'Alpha'), text('n', 'New')]);
		await settle();
		expect(builder.applyRemoteOps).toHaveBeenCalledWith([
			{ kind: 'insert', block: text('n', 'New'), afterId: 'a' },
		]);
		unmount();
	});

	it('sends a local edit as a block operation based on the version it saw', async () => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')]);
		await settle();

		bridge.blocks.value = [text('a', 'Alpha edited')];
		await settle();
		expect(bridge.hasChanges.value).toBe(true);
		await elapse(400);

		const call = mutation.mock.calls.find(([fn]) => fn === 'sessions.applyOps');
		expect(call?.[1]).toMatchObject({
			target: { type: 'emailTemplate', id: 't1' },
			ops: [{ kind: 'update', afterId: null, baseVersion: 1 }],
		});
		expect(JSON.parse(call?.[1].ops[0].block).content.html).toBe('Alpha edited');
		unmount();
	});

	it("hands other people's edits to the builder without replacing the canvas", async () => {
		const { bridge, builder, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')]);
		await settle();
		bridge.builderRef.value = builder;

		queries['sessions.get']!.value = sessionRow(2, [text('a', 'Alpha'), text('n', 'New')]);
		await settle();
		expect(builder.applyRemoteOps).toHaveBeenCalledWith([
			{ kind: 'insert', block: text('n', 'New'), afterId: 'a' },
		]);
		expect(builder.loadState).not.toHaveBeenCalled();
		expect(bridge.hasChanges.value).toBe(true);
		unmount();
	});

	it('saves the session with the version it has seen and its base revision', async () => {
		const { bridge, save, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(4, [text('a', 'Alpha')], { savedVersion: 3 });
		await settle();

		const pending = bridge.save();
		// The save reaches the point where it waits for the server to catch up.
		await elapse(0);
		queries['sessions.get']!.value = sessionRow(4, [text('a', 'Alpha')], {
			savedVersion: 4,
			baseRevision: 3,
		});
		await pending;

		expect(save).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ revision: 2, coeditVersion: 4 })
		);
		expect(bridge.hasChanges.value).toBe(false);
		unmount();
	});

	it('shows nothing the session query delivered before its own open landed', async () => {
		// `open` drops a session nobody had open for an hour. A state read before
		// it may still be that dropped draft; shown and then replaced by the new
		// session, this tab would push the abandoned changes back in as its own.
		let finishOpen: () => void = () => {};
		mutation.mockImplementation(async (fn: string) => {
			if (fn === 'sessions.open') {
				await new Promise<void>((resolve) => {
					finishOpen = resolve;
				});
			}
			if (fn === 'sessions.applyOps') return { version: 2 };
			return null;
		});
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(7, [text('a', 'Abandoned draft')], {
			sessionId: 'old',
			savedVersion: 2,
		});
		await settle();
		expect(bridge.isConnecting.value).toBe(true);

		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')], {
			sessionId: 'new',
			savedVersion: 1,
		});
		finishOpen();
		await settle();
		await settle();
		expect(bridge.isConnecting.value).toBe(false);
		expect(bridge.blocks.value.map((b) => (b.content as { html: string }).html)).toEqual(['Alpha']);
		await elapse(400);
		expect(mutation).not.toHaveBeenCalledWith('sessions.applyOps', expect.anything());
		unmount();
	});

	it('shows the sanitized copy the server stored instead of sending its edit again', async () => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')]);
		await settle();
		let version = 1;
		mutation.mockImplementation(async (fn: string, args: { ops?: { block: string }[] }) => {
			if (fn !== 'sessions.applyOps') return { isLeaseHeld: false, heldBy: null };
			// The server sanitizes the HTML it stores, and the subscription
			// delivers that before the mutation resolves.
			const sent = JSON.parse(args.ops![0]!.block) as EditorBlock;
			const html = (sent.content as { html: string }).html.replace('<br>', '<br />');
			version += 1;
			queries['sessions.get']!.value = sessionRow(version, [text('a', html)]);
			await nextTick();
			return { version };
		});

		bridge.blocks.value = [text('a', 'Alpha<br>edited')];
		await settle();
		await elapse(1200);

		const sends = mutation.mock.calls.filter(([fn]) => fn === 'sessions.applyOps');
		expect(sends).toHaveLength(1);
		expect(bridge.blocks.value.map((b) => (b.content as { html: string }).html)).toEqual([
			'Alpha<br />edited',
		]);
		expect(bridge.coediting?.hasUnsent.value).toBe(false);
		unmount();
	});

	it('takes the edit lease only for its own change to the selected block', async () => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha'), text('b', 'Beta')]);
		await settle();
		bridge.onCollabFocus({ selectedRootId: 'a', inlineEditRootId: null });
		await settle();
		const leases = () =>
			mutation.mock.calls
				.filter(([fn]) => fn === 'presence.heartbeat')
				.map(([, args]) => (args as { leaseBlockId: string | null }).leaseBlockId);

		// Someone else changes the block this tab has selected.
		queries['sessions.get']!.value = sessionRow(2, [text('a', 'Theirs'), text('b', 'Beta')]);
		await settle();
		await settle();
		expect(bridge.blocks.value.map((b) => (b.content as { html: string }).html)).toEqual([
			'Theirs',
			'Beta',
		]);
		expect(leases().every((lease) => lease === null)).toBe(true);

		// This tab changes it.
		bridge.blocks.value = [text('a', 'Mine'), text('b', 'Beta')];
		await settle();
		await settle();
		expect(leases()).toContain('a');
		unmount();
	});

	it('gives up its lease when the tab is hidden', async () => {
		const { bridge, unmount } = setup();
		queries['sessions.get']!.value = sessionRow(1, [text('a', 'Alpha')]);
		await settle();
		bridge.onCollabFocus({ selectedRootId: 'a', inlineEditRootId: 'a' });
		await settle();
		const last = () =>
			mutation.mock.calls.findLast(([fn]) => fn === 'presence.heartbeat')?.[1] as
				| { leaseBlockId: string | null }
				| undefined;
		expect(last()?.leaseBlockId).toBe('a');

		let hidden = true;
		Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
		try {
			document.dispatchEvent(new Event('visibilitychange'));
			await settle();
			expect(last()?.leaseBlockId).toBeNull();
		} finally {
			hidden = false;
			Reflect.deleteProperty(document, 'hidden');
		}
		unmount();
	});

	it('edits the classic way when the member may not co-edit', async () => {
		canManage = false;
		const { bridge, unmount } = setup();
		await settle();
		expect(bridge.isConnecting.value).toBe(false);
		expect(bridge.coediting?.status.value).toBe('unavailable');
		expect(bridge.blocks.value.map((b) => b.id)).toEqual(['a', 'b']);
		expect(mutation).not.toHaveBeenCalledWith('sessions.open', expect.anything());
		unmount();
	});
});
