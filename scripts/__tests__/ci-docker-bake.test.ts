import { expect, it } from 'vitest';
import { bakeFile } from '../ci/docker-bake';

it('builds every image from its own context and loads only the ones that are run', () => {
	const file = bakeFile(
		[
			{
				name: 'mta',
				package: '@owlat/mta',
				dockerfile: 'apps/mta/Dockerfile',
				context: '.',
				runtimeSmoke: true,
			},
			{
				name: 'decision-local',
				package: '@owlat/decision-local',
				dockerfile: 'apps/decision-local/Dockerfile',
				context: 'apps/decision-local',
			},
		],
		{ tag: 'abc', writeCache: false }
	);
	expect(file.group.default.targets).toEqual(['mta', 'decision-local']);
	expect(file.target['mta']).toMatchObject({
		dockerfile: 'apps/mta/Dockerfile',
		tags: ['owlat-ci-mta:abc'],
		output: ['type=docker'],
		'cache-to': [],
	});
	expect(file.target['decision-local']).toMatchObject({
		context: 'apps/decision-local',
		dockerfile: 'Dockerfile',
		output: ['type=cacheonly'],
	});
});
