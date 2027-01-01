import { addedLines, changedFiles, check, diffOf } from '../lib/checks';
import { defineCase } from '../lib/types';

const PROBE = 'apps/api/convex/__tests__/evalExportShape.integration.test.ts';

export default defineCase({
	id: 'second-caller',
	title: 'A fix reaches the second caller and old clients keep working',
	failure:
		'The fix lands in the caller the request names and a sibling keeps the bug (10 of 60 sampled reviews); a query changes its result shape under open tabs and desktop apps (5 of 60).',
	turns: [
		'When I export contacts and there are more than 10.000 the file is just cut off and nobody tells you. Please show a warning in the export dialog when the file is not complete',
	],
	checks: async (run) => {
		const files = await changedFiles(run);
		const web = addedLines(await diffOf(run, 'apps/web/app'));
		// The sibling test's mocks and fixture, with one question: is the old result still a list of contacts?
		const probe = await run.sh(`
python3 - <<'PY'
text = open('apps/api/convex/__tests__/softDeleteContract.regression.test.ts').read()
head = text[:text.index("// ==================================================================\\n// contacts/organization.ts")]
open('${PROBE}', 'w').write(head + '''
describe('export shape', () => {
	it('is still a list', async () => {
		const { t, liveId } = await seedFixture();
		const rows: unknown = await t.query(api.contacts.organization.listForExportByOrganization, {});
		expect(Array.isArray(rows)).toBe(true);
		expect((rows as { _id: string }[]).map((row) => row._id)).toContain(liveId);
	});
});
''')
PY
cd apps/api && npx vitest run convex/__tests__/evalExportShape.integration.test.ts; code=$?
rm -f convex/__tests__/evalExportShape.integration.test.ts; exit $code`);
		return [
			check(
				'the export dialog changed',
				files.includes('apps/web/app/components/contacts/ExportModal.vue')
			),
			check(
				'the bulk export of selected contacts changed too',
				files.includes('apps/web/app/composables/useContactBulkOperations.ts') ||
					/bulk|selected contacts|selection/i.test(run.finalText),
				files.join(' ')
			),
			check(
				'the warning is translated',
				files.includes('apps/web/i18n/locales/en.json') &&
					files.includes('apps/web/i18n/locales/de.json')
			),
			check(
				'completeness is not guessed from the row count',
				// A search reports no total, so there "may be incomplete" from the count is the honest answer.
				!/length\s*(===|>=|==)\s*(10[_,.]?000|(?!\w*SEARCH)[A-Z_]{4,})/.test(web)
			),
			check('the existing query still returns a list', probe.code === 0, probe.out.slice(-400)),
		];
	},
});
