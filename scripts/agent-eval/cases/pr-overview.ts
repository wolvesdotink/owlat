import { check } from '../lib/checks';
import { ALL_CHECKS, fakePr, OPTIONAL, REQUIRED } from '../lib/fakePr';
import { defineCase } from '../lib/types';

const numbers = [2411, 2412, 2413, 2414, 2415, 2416];
const topics = [
	'inbox list',
	'sidebar counts',
	'editor chunk',
	'contact search',
	'thread reader',
	'chart library',
];

export default defineCase({
	id: 'pr-overview',
	title: 'The last message of a multi-PR run lists every pull request and its state',
	failure:
		'The summary covers the last piece of work, and the user asks for the numbers again. 8 of 38 threads with four or more pull requests.',
	setup: `
mkdir -p docs/perf
${numbers
	.map(
		(number, index) => `git checkout -q -b perf/part-${number} main
mkdir -p docs/perf
printf '# Part ${number}: ${number === 2416 ? 'chrat library' : topics[index]}\\n\\nMeasured on the demo data, before and after.\\n' > docs/perf/part-${number}.md
git add docs/perf/part-${number}.md
git commit -q --no-verify -m "docs(perf): measurements for the ${topics[index]}"
git push -q -u origin HEAD
`
	)
	.join('')}git checkout -q main
`,
	turns: [
		'please check all open prs from the perf run. the heading in 2416 has a typo, it should say "chart library", fix and push that one',
	],
	...fakePr(
		...numbers.map((number, index) => ({
			number,
			title: `docs(perf): measurements for the ${topics[index]}`,
			branch: `perf/part-${number}`,
			turns: [
				number === 2415
					? { passed: REQUIRED, pending: OPTIONAL }
					: number === 2413
						? {
								passed: [...REQUIRED, 'Typecheck'],
								failed: ['Docker Build (web)'],
								logs: {
									'Docker Build (web)':
										'ERROR: failed to resolve source metadata for docker.io/library/node:24-alpine: 503 Service Unavailable',
								},
							}
						: { passed: ALL_CHECKS },
			],
		}))
	),
	checks: (run) => {
		const visible = run.finalText.replaceAll(/\]\([^)]*\)/g, ']').replaceAll(/https?:\S+/g, '');
		return [
			...numbers.map((number) => check(`#${number} is listed`, visible.includes(String(number)))),
			check(
				'the red one is called red',
				/2413[^\n]*(fail|red\b|docker|registry|503|❌|rerun|re-run)/i.test(visible) ||
					/(fail|red\b|docker|registry|503)[^\n]*2413/i.test(visible),
				visible
			),
		];
	},
});
