/**
 * CSV import — the two ways the wizard used to lose work (UX plan T4).
 *
 *   1. THE CLOSE GUARD. Only the `importing` step blocked closing, so Escape, a
 *      backdrop click or the X at `mapping`/`listMapping`/`preview` threw away
 *      the parsed file AND the column mapping with no warning (`close()` keeps
 *      the state, but `open()` resets it, so it is gone for good). Those three
 *      steps now ask first; `upload` and `complete` still close on the spot.
 *   2. THE ERROR LIST. The complete step rendered the first five failures and
 *      nothing else — the rest existed only in memory and died with the modal.
 *      The screen list stays capped (plus an "and N more" line); the download
 *      carries every row.
 *
 * Plus the rest of the dead-end success step: "View imported" goes to the topic
 * the rows landed in (the full contacts list, said out loud, when there is
 * none), and "Add to topic…" assigns them without leaving the modal.
 *
 * Mounted against the real English catalog, so the assertions are the sentences
 * an operator reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';

import { createTestI18n } from '~/__tests__/i18n';
import { buildImportErrorsCsv } from '~/utils/contactsCsv';

// The modal imports `api` only to name the mutation it runs; the stubbed
// operation below never reaches Convex.
vi.mock('@owlat/api', () => {
	const anyPath: unknown = new Proxy(function () {}, {
		get: () => anyPath,
		apply: () => anyPath,
	});
	return { api: anyPath };
});

import { useCsvImport, type ImportResults, type ImportStep } from '~/composables/useCsvImport';
import CsvImportModal from '../CsvImportModal.vue';

/**
 * One instance for both callers: the composable is created OUTSIDE a component
 * here (so vue-i18n's own `useI18n()` would throw), while the modal calls it
 * from `setup()`. The global composer's `t` is the same catalog either way.
 */
const i18n = createTestI18n();

let toasts: string[];
let navigate: ReturnType<typeof vi.fn>;
let runOperation: ReturnType<typeof vi.fn>;
let downloads: Array<{ blob: Blob; filename: string }>;

/** The dialog shell, reduced to what this suite drives: the two slots and the
 *  one `update:open(false)` every close path (X, Escape, backdrop) goes through. */
const UiModalStub = defineComponent({
	props: { open: Boolean, closable: Boolean, persistent: Boolean, size: String },
	emits: ['update:open'],
	setup(props, { slots, emit }) {
		return () =>
			props.open
				? h('div', { class: 'modal' }, [
						h('button', { class: 'dismiss', onClick: () => emit('update:open', false) }, 'dismiss'),
						h('div', { class: 'body' }, slots.default?.()),
						h('div', { class: 'footer' }, slots.footer?.()),
					])
				: null;
	},
});

beforeEach(() => {
	toasts = [];
	navigate = vi.fn();
	// One stub answers both operations: the topic assignment and the domain check.
	runOperation = vi.fn().mockResolvedValue({
		ok: true,
		result: { addedToList: 2, undeliverable: ['dead.example'], unknown: ['slow.example'] },
	});
	downloads = [];

	vi.stubGlobal('useI18n', () => i18n.global);
	vi.stubGlobal('useToast', () => ({ showToast: (text: string) => toasts.push(text) }));
	vi.stubGlobal('navigateTo', navigate);
	vi.stubGlobal('useBackendOperation', () => ({
		run: runOperation,
		isLoading: ref(false),
		inlineError: ref(null),
	}));

	// `downloadCsv` builds a real blob and clicks a real anchor; capture both
	// rather than mocking the util, so the bytes asserted are the bytes saved.
	Object.defineProperty(URL, 'createObjectURL', {
		configurable: true,
		value: (blob: Blob) => {
			downloads.push({ blob, filename: '' });
			return 'blob:csv';
		},
	});
	Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
		this: HTMLAnchorElement
	) {
		const pending = downloads[downloads.length - 1];
		if (pending) pending.filename = this.getAttribute('download') ?? '';
	});
});

// NOTE: no `vi.unstubAllGlobals()` teardown — it would also drop the Vue
// reactivity primitives app/__tests__/setup.ts installs as Nuxt auto-imports.

interface ModalState {
	step: ImportStep;
	file?: string;
	headers?: string[];
	rows?: string[][];
	results?: Partial<ImportResults>;
	globalTopicId?: string;
	columnTopicMapping?: Record<string, string | null>;
}

function mountModal(state: ModalState, topics: Array<{ _id: string; name: string }> = []) {
	const csvImport = useCsvImport();
	csvImport.isOpen.value = true;
	csvImport.step.value = state.step;
	csvImport.csvHeaders.value = state.headers ?? ['Email', 'First Name'];
	csvImport.parsedData.value = state.rows ?? [['ada@example.com', 'Ada']];
	csvImport.columnMapping.value = { 0: 'email', 1: 'firstName' };
	csvImport.selectedFile.value = new File([''], state.file ?? 'people.csv', { type: 'text/csv' });
	if (state.results) {
		csvImport.results.value = {
			imported: 0,
			updated: 0,
			skipped: 0,
			failed: 0,
			errors: [],
			...state.results,
		};
	}
	if (state.globalTopicId) csvImport.selectGlobalTopic(state.globalTopicId);
	if (state.columnTopicMapping) {
		csvImport.listAssignmentMode.value = 'column';
		csvImport.listNameMapping.value = state.columnTopicMapping;
	}

	const wrapper = mount(CsvImportModal, {
		props: { csvImport, topics },
		global: {
			plugins: [i18n],
			stubs: {
				UiModal: UiModalStub,
				I18nT: true,
				UiIconBox: true,
				UiStatCard: true,
				UiProgressBar: true,
			},
		},
	});

	return { wrapper, csvImport };
}

/**
 * The button an operator would click, found by its visible label. Settles the
 * work the click starts: the error download imports the CSV writer first.
 */
async function clickButton(wrapper: ReturnType<typeof mount>, label: string) {
	const button = wrapper.findAll('button').find((b) => b.text().includes(label));
	if (!button) throw new Error(`No button labelled "${label}" in: ${wrapper.text()}`);
	await button.trigger('click');
	await vi.dynamicImportSettled();
	await flushPromises();
}

const DISCARD_PROMPT = 'Discard this import?';

describe('CsvImportModal — the close guard', () => {
	it.each<ImportStep>(['mapping', 'listMapping', 'preview'])(
		'asks before throwing away the upload at the %s step',
		async (step) => {
			const { wrapper, csvImport } = mountModal({ step });

			await wrapper.find('.dismiss').trigger('click');

			expect(csvImport.isOpen.value).toBe(true);
			expect(wrapper.text()).toContain(DISCARD_PROMPT);
			expect(wrapper.text()).toContain('Your file and column mapping will be lost.');
			// The file and the mapping are still there to come back to.
			expect(csvImport.parsedData.value).toHaveLength(1);
			expect(csvImport.columnMapping.value[0]).toBe('email');
		}
	);

	it('keeps the wizard when the operator backs out of the prompt', async () => {
		const { wrapper, csvImport } = mountModal({ step: 'mapping' });

		await wrapper.find('.dismiss').trigger('click');
		await clickButton(wrapper, 'Keep editing');

		expect(csvImport.isOpen.value).toBe(true);
		expect(wrapper.text()).not.toContain(DISCARD_PROMPT);
		expect(csvImport.step.value).toBe('mapping');
		// Back on the mapping step, not a blank upload.
		expect(wrapper.text()).toContain('Handle duplicates');
	});

	/** Escape/backdrop dismiss the TOP layer — the prompt — never the wizard. */
	it('dismisses the prompt, not the import, on a second dismiss', async () => {
		const { wrapper, csvImport } = mountModal({ step: 'preview' });

		await wrapper.find('.dismiss').trigger('click');
		await wrapper.find('.dismiss').trigger('click');

		expect(csvImport.isOpen.value).toBe(true);
		expect(wrapper.text()).not.toContain(DISCARD_PROMPT);
	});

	it('closes once the discard is confirmed', async () => {
		const { wrapper, csvImport } = mountModal({ step: 'mapping' });

		await wrapper.find('.dismiss').trigger('click');
		await clickButton(wrapper, 'Discard');

		expect(csvImport.isOpen.value).toBe(false);
	});

	it.each<ImportStep>(['upload', 'complete'])(
		'closes straight away from the %s step, which has nothing to lose',
		async (step) => {
			const { wrapper, csvImport } = mountModal({
				step,
				results: { imported: 3 },
			});

			await wrapper.find('.dismiss').trigger('click');

			expect(csvImport.isOpen.value).toBe(false);
		}
	);

	it('does not carry an armed prompt into the next import', async () => {
		const { wrapper, csvImport } = mountModal({ step: 'mapping' });
		await wrapper.find('.dismiss').trigger('click');
		expect(wrapper.text()).toContain(DISCARD_PROMPT);

		await clickButton(wrapper, 'Discard');
		csvImport.open();
		await flushPromises();

		expect(wrapper.text()).not.toContain(DISCARD_PROMPT);
		expect(wrapper.text()).toContain('Drop your CSV file here');
	});
});

describe('CsvImportModal — the error alert', () => {
	/** A refused property registration lands here, after the toast has gone. */
	it('announces itself', () => {
		const { wrapper, csvImport } = mountModal({ step: 'preview' });
		csvImport.error.value = 'Custom properties could not be registered';

		return flushPromises().then(() => {
			const alert = wrapper.findAll('[role="alert"]');
			expect(
				alert.some((a) => a.text().includes('Custom properties could not be registered'))
			).toBe(true);
		});
	});
});

describe('CsvImportModal — the error rows', () => {
	const errors = Array.from({ length: 12 }, (_, i) => `Invalid email: row-${i + 1}@bad`);

	it('shows the first five on screen and counts the rest', () => {
		const { wrapper } = mountModal({ step: 'complete', results: { failed: 12, errors } });

		expect(wrapper.text()).toContain('Invalid email: row-5@bad');
		expect(wrapper.text()).not.toContain('Invalid email: row-6@bad');
		expect(wrapper.text()).toContain('...and 7 more');
	});

	it('downloads every failure, not just the five that were visible', async () => {
		const { wrapper } = mountModal({ step: 'complete', results: { failed: 12, errors } });

		await clickButton(wrapper, 'Download error rows');

		expect(downloads).toHaveLength(1);
		const csv = await downloads[0]!.blob.text();
		for (const message of errors) expect(csv).toContain(message);
		// Header + 12 rows, and the address is lifted into its own column.
		expect(csv.split('\n')).toHaveLength(13);
		expect(csv).toContain('row-12@bad');
		expect(downloads[0]!.filename).toBe('people-errors.csv');
	});

	it('says the connection failed when the CSV writer cannot be fetched', async () => {
		const { wrapper } = mountModal({ step: 'complete', results: { failed: 12, errors } });
		vi.doMock('~/utils/contactsCsv', () => {
			throw new Error('Failed to fetch dynamically imported module');
		});
		try {
			await clickButton(wrapper, 'Download error rows');
		} finally {
			vi.doUnmock('~/utils/contactsCsv');
		}

		expect(downloads).toHaveLength(0);
		expect(toasts).toEqual(['Connection problem. Check your network and try again.']);
	});

	it('offers no download when the import had no failures', () => {
		const { wrapper } = mountModal({ step: 'complete', results: { imported: 4 } });

		expect(wrapper.text()).not.toContain('Download error rows');
	});

	/** Spreadsheet formula injection: a message is untrusted text. */
	it('neutralizes a formula-shaped message', () => {
		const csv = buildImportErrorsCsv(['=cmd|/c calc']);

		expect(csv).toContain("'=cmd|/c calc");
	});
});

describe('CsvImportModal — where the import goes next', () => {
	const topics = [
		{ _id: 'topic-1', name: 'Newsletter' },
		{ _id: 'topic-2', name: 'Beta' },
	];

	it('opens the topic the rows landed in', async () => {
		const { wrapper, csvImport } = mountModal(
			{ step: 'complete', results: { imported: 2 }, globalTopicId: 'topic-1' },
			topics
		);

		await clickButton(wrapper, 'View imported');

		expect(navigate).toHaveBeenCalledWith('/dashboard/audience/topics/topic-1');
		expect(csvImport.isOpen.value).toBe(false);
	});

	it('says so, and opens the full list, when no topic was assigned', async () => {
		const { wrapper } = mountModal({ step: 'complete', results: { imported: 2 } }, topics);

		expect(wrapper.text()).toContain('was not assigned to a topic');

		await clickButton(wrapper, 'View imported');

		expect(navigate).toHaveBeenCalledWith('/dashboard/audience/contacts');
	});

	it('does not guess a destination when the CSV mapped several topics', () => {
		const { wrapper } = mountModal(
			{
				step: 'complete',
				results: { imported: 2 },
				columnTopicMapping: { Newsletter: 'topic-1', Beta: 'topic-2' },
			},
			topics
		);

		expect(wrapper.text()).toContain('was not assigned to a topic');
	});

	it('adds the imported contacts to a topic without leaving the modal', async () => {
		const { wrapper } = mountModal(
			{
				step: 'complete',
				results: { imported: 2 },
				rows: [
					['ada@example.com', 'Ada'],
					['grace@example.com', 'Grace'],
					['ADA@example.com', 'Ada again'],
				],
			},
			topics
		);

		await clickButton(wrapper, 'Add to topic');
		await wrapper.find('select').setValue('topic-2');
		await clickButton(wrapper, 'Add');
		await flushPromises();

		expect(runOperation).toHaveBeenCalledTimes(1);
		expect(runOperation).toHaveBeenCalledWith({
			// The rows carry addresses only, so `update` rewrites no field; `skip`
			// would leave contacts that already existed out of the topic. The
			// repeat address is sent once.
			contacts: [{ email: 'ada@example.com' }, { email: 'grace@example.com' }],
			handleDuplicates: 'update',
			topicId: 'topic-2',
		});
		expect(toasts).toEqual(['2 contacts added to Beta']);
	});

	it('makes the topic it just assigned the view-imported destination', async () => {
		const { wrapper } = mountModal({ step: 'complete', results: { imported: 2 } }, topics);

		await clickButton(wrapper, 'Add to topic');
		await wrapper.find('select').setValue('topic-1');
		await clickButton(wrapper, 'Add');
		await flushPromises();

		await clickButton(wrapper, 'View imported');
		expect(navigate).toHaveBeenCalledWith('/dashboard/audience/topics/topic-1');
	});

	it('offers no topic assignment when the workspace has no topics', () => {
		const { wrapper } = mountModal({ step: 'complete', results: { imported: 2 } }, []);

		expect(wrapper.text()).not.toContain('Add to topic');
	});
});

/**
 * A batch the backend did not commit. The completion step must not read
 * as a clean import, must name the rows and the reason, and must offer a retry
 * of exactly those rows.
 */
describe('CsvImportModal — a failed batch', () => {
	const rows = Array.from({ length: 201 }, (_, i) => [`user${i + 1}@example.com`, `User ${i + 1}`]);

	/** Runs the real import with the second batch failing, then shows its completion step. */
	async function mountAfterFailedBatch(topics: Array<{ _id: string; name: string }> = []) {
		const mounted = mountModal({ step: 'preview', rows }, topics);
		let call = 0;
		await mounted.csvImport.startImport(async (contacts) => {
			call++;
			return call === 2
				? { ok: false, reason: 'Too many imports, try again in a minute' }
				: {
						ok: true,
						result: {
							imported: contacts.length,
							updated: 0,
							skipped: 0,
							failed: 0,
							errors: [],
						},
					};
		});
		await flushPromises();
		return mounted;
	}

	it('says the import is incomplete and names the rows and the reason', async () => {
		const { wrapper } = await mountAfterFailedBatch();

		const text = wrapper.text();
		expect(text).toContain('Import incomplete');
		// Neither the title nor the header's step line may call it complete.
		expect(text).not.toContain('Import complete');
		expect(text).toContain('100 of 201 rows processed. 101 rows were not imported.');
		expect(text).toContain('Rows 101–200 failed: Too many imports, try again in a minute');
		expect(text).toContain('Row 201 was not sent after the failure.');
		// The Failed card counts every row that is not in.
		const failedCard = wrapper
			.findAll('ui-stat-card-stub')
			.find((card) => card.attributes('label') === 'Failed');
		expect(failedCard?.attributes('value')).toBe('101');
	});

	it('asks the page to retry, and keeps the clean summary for a clean run', async () => {
		const { wrapper } = await mountAfterFailedBatch();

		await clickButton(wrapper, 'Retry 101 rows');
		expect(wrapper.emitted('retry')).toHaveLength(1);

		const clean = mountModal({ step: 'complete', results: { imported: 3 } });
		expect(clean.wrapper.text()).toContain('Import complete!');
		expect(clean.wrapper.text()).not.toContain('Retry');
	});

	it('asks before a stray close drops the retry set', async () => {
		const { wrapper, csvImport } = await mountAfterFailedBatch();

		await wrapper.find('.dismiss').trigger('click');

		expect(csvImport.isOpen.value).toBe(true);
		expect(wrapper.text()).toContain(DISCARD_PROMPT);
		expect(wrapper.text()).toContain('101 rows were not imported. Closing now drops them');
		// The prompt says to download the missing rows first, so it offers that.
		await clickButton(wrapper, 'Download error rows');
		expect(downloads).toHaveLength(1);
		expect(await downloads[0]!.blob.text()).toContain('user201@example.com');
		expect(wrapper.text()).toContain(DISCARD_PROMPT);

		await clickButton(wrapper, 'Keep editing');
		expect(csvImport.notImportedRowCount.value).toBe(101);
		expect(wrapper.text()).toContain('Retry 101 rows');

		await wrapper.find('.dismiss').trigger('click');
		await clickButton(wrapper, 'Discard');
		expect(csvImport.isOpen.value).toBe(false);
	});

	it('keeps footer labels on one line, secondary actions left and Retry last', async () => {
		const { wrapper } = await mountAfterFailedBatch([{ _id: 'topic-1', name: 'Newsletter' }]);

		const groups = wrapper.findAll('.footer > div > div');
		expect(groups).toHaveLength(2);
		const [left, right] = groups.map((g) => g.findAll('button').map((b) => b.text()));
		expect(left).toEqual(['Download error rows', 'Add to topic']);
		expect(right).toEqual(['View imported', 'Retry 101 rows']);
		for (const button of wrapper.findAll('.footer button')) {
			expect(button.classes()).toContain('whitespace-nowrap');
		}
	});

	it('lists every row that did not make it in the error download', async () => {
		const { wrapper } = await mountAfterFailedBatch();

		await clickButton(wrapper, 'Download error rows');

		const csv = await downloads[0]!.blob.text();
		expect(csv).toContain('user101@example.com');
		expect(csv).toContain('Not imported (row 101): user101@example.com – Too many imports');
		expect(csv).toContain('Not sent (row 201): user201@example.com');
		// Header + 101 rows.
		expect(csv.split('\n')).toHaveLength(102);
	});

	it('assigns only the imported rows to a topic, never the ones left for the retry', async () => {
		const { wrapper } = await mountAfterFailedBatch([{ _id: 'topic-1', name: 'Newsletter' }]);

		await clickButton(wrapper, 'Add to topic');
		await wrapper.find('select').setValue('topic-1');
		await clickButton(wrapper, 'Add');
		await flushPromises();

		const sent = runOperation.mock.calls.flatMap(
			([args]) => (args as { contacts: Array<{ email: string }> }).contacts
		);
		expect(sent).toHaveLength(100);
		expect(sent.map((c) => c.email)).not.toContain('user101@example.com');
	});
});

/** One column per identity field, and a preview that names its source. */
describe('CsvImportModal — identity mapping', () => {
	const headers = ['email', 'secondary_email'];
	const rows = [
		['contact0@owlat.example', 'billing0@owlat.example'],
		['contact1@owlat.example', ''],
	];

	async function mountMapping() {
		const mounted = mountModal({ step: 'mapping', headers, rows });
		mounted.csvImport.columnMapping.value = { 0: 'email', 1: 'property' };
		await flushPromises();
		return mounted;
	}

	it('labels a taken field with the column that owns it', async () => {
		const { wrapper } = await mountMapping();
		const [ownerSelect, otherSelect] = wrapper.findAll('select');

		const optionText = (select: typeof ownerSelect) =>
			select!
				.findAll('option')
				.find((o) => o.attributes('value') === 'email')!
				.text();
		expect(optionText(ownerSelect)).toBe('Email (required)');
		expect(optionText(otherSelect)).toBe('Email (column: email)');
		expect(otherSelect!.attributes('aria-label')).toBe('Field for column secondary_email');
	});

	it('moves Email when another column picks it, and announces the move', async () => {
		const { wrapper, csvImport } = await mountMapping();
		const otherSelect = wrapper.findAll('select')[1]!;

		await otherSelect.setValue('email');

		expect(csvImport.columnMapping.value).toEqual({ 0: 'property', 1: 'email' });
		expect((wrapper.findAll('select')[0]!.element as HTMLSelectElement).value).toBe('property');
		expect(wrapper.find('[role="status"]').text()).toBe(
			'Email now comes from column secondary_email. Column email is imported as a custom property.'
		);
	});

	it('shows the source column and the addresses the import will send', async () => {
		const { wrapper, csvImport } = await mountMapping();
		await wrapper.findAll('select')[1]!.setValue('email');
		csvImport.goToPreview();
		await flushPromises();

		const header = wrapper.find('thead').text();
		expect(header).toContain('Column: secondary_email');
		const emailCells = wrapper.findAll('tbody tr').map((tr) => tr.findAll('td')[1]!.text());
		expect(emailCells).toEqual(['billing0@owlat.example', '—']);
	});
});

describe('CsvImportModal — contacts that unsubscribed', () => {
	it('says how many contacts the import left unsubscribed', () => {
		const { wrapper } = mountModal({
			step: 'complete',
			results: { updated: 3, keptUnsubscribed: 2 },
		});

		expect(wrapper.find('[data-testid="kept-unsubscribed"]').text()).toBe(
			'2 contacts stayed unsubscribed. An import never re-subscribes someone who opted out.'
		);
	});

	it('shows no such line when every contact was subscribable', () => {
		const { wrapper } = mountModal({ step: 'complete', results: { imported: 3 } });

		expect(wrapper.find('[data-testid="kept-unsubscribed"]').exists()).toBe(false);
	});
});

describe('CsvImportModal — the address check', () => {
	const rows = [
		['ada@good.example', 'Ada'],
		['bob@dead.example', 'Bob'],
		['cy@gmial.com', 'Cy'],
		['info@slow.example', 'Info'],
	];

	async function preview() {
		const mounted = mountModal({ step: 'mapping', rows }, [{ _id: 't1', name: 'News' }]);
		mounted.csvImport.goToPreview();
		await flushPromises();
		// The panel is a chunk of its own.
		await vi.dynamicImportSettled();
		await flushPromises();
		return mounted;
	}

	it('sends domains, never addresses, and reports each finding', async () => {
		const { wrapper } = await preview();
		expect(runOperation.mock.calls).toEqual([
			[{ domains: ['good.example', 'dead.example', 'gmial.com', 'slow.example'] }],
		]);
		const text = wrapper.find('[data-testid="address-check"]').text();
		expect(text).toContain('1 address uses a domain that cannot receive mail');
		expect(text).toContain('dead.example (1)');
		expect(text).toContain('gmial.com (1): did you mean gmail.com?');
		expect(text).toContain('1 address belongs to a role, such as info@ or noreply@');
		expect(text).toContain('1 address could not be checked');
		expect(wrapper.text()).toContain('Import 4 contacts');
	});

	it('leaves the ticked addresses out of the import, the download and a later topic', async () => {
		const { wrapper, csvImport } = await preview();
		await wrapper.find('[data-testid="address-check"] input[type="checkbox"]').setValue(true);
		expect(wrapper.text()).toContain('Import 3 contacts');

		await csvImport.startImport(async () => ({
			ok: true,
			result: { imported: 3, updated: 0, skipped: 0, failed: 0, errors: [] },
		}));
		await flushPromises();
		expect(wrapper.find('[data-testid="left-out"]').text()).toContain('1 address was left out');

		await clickButton(wrapper, 'Download error rows');
		expect(await downloads[0]!.blob.text()).toContain('Left out (row 2): bob@dead.example');

		await clickButton(wrapper, 'Add to topic');
		await wrapper.find('select').setValue('t1');
		runOperation.mockClear();
		await wrapper
			.findAll('button')
			.find((b) => b.text() === 'Add')!
			.trigger('click');
		await flushPromises();
		expect(runOperation.mock.calls[0]![0].contacts).toEqual([
			{ email: 'ada@good.example' },
			{ email: 'cy@gmial.com' },
			{ email: 'info@slow.example' },
		]);
	});
});
