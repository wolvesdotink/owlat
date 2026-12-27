import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { groupReleaseImages, parseReleaseImages, releaseBakeFile } from '../ci/release-bake';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const manifestImages = parseReleaseImages(
	readFileSync(join(REPOSITORY_ROOT, 'docker/images.json'), 'utf8'),
	'docker/images.json'
);

describe('release image bake grouping', () => {
	it('covers every manifest image once and batches fast services into one group', () => {
		const groups = groupReleaseImages(manifestImages);
		expect(groups.map((g) => g.id)).toEqual(['web', 'convex-deploy', 'decision-local', 'services']);
		const flattened = groups.flatMap((g) => g.images.map((i) => i.name)).sort();
		expect(flattened).toEqual(manifestImages.map((i) => i.name).sort());
	});

	it('emits per-arch push-by-digest bake targets with OCI labels, attestations, and GHA caches', () => {
		const services = groupReleaseImages(manifestImages).find((g) => g.id === 'services')!;
		const bake = releaseBakeFile(services.images, {
			imagePrefix: 'ghcr.io/wolvesdotink',
			platform: 'linux/arm64',
			version: '0.6.30',
			gitSha: 'deadbeef',
			buildDate: '2026-12-27T00:00:00Z',
			sourceUrl: 'https://github.com/wolvesdotink/owlat',
		});
		expect(bake.group.default.targets).toEqual(services.images.map((i) => i.name));
		expect(bake.target['mta']).toEqual({
			context: '.',
			dockerfile: 'apps/mta/Dockerfile',
			platforms: ['linux/arm64'],
			tags: ['ghcr.io/wolvesdotink/mta'],
			labels: {
				'org.opencontainers.image.title': 'owlat-mta',
				'org.opencontainers.image.description': 'Owlat MTA (mail transfer agent)',
				'org.opencontainers.image.source': 'https://github.com/wolvesdotink/owlat',
				'org.opencontainers.image.revision': 'deadbeef',
				'org.opencontainers.image.version': '0.6.30',
				'org.opencontainers.image.created': '2026-12-27T00:00:00Z',
			},
			args: {
				OWLAT_VERSION: '0.6.30',
				OWLAT_GIT_SHA: 'deadbeef',
				OWLAT_BUILD_DATE: '2026-12-27T00:00:00Z',
			},
			output: ['type=image,push-by-digest=true,name-canonical=true,push=true'],
			attest: ['type=provenance,mode=max', 'type=sbom'],
			'cache-from': ['type=gha,scope=mta', 'type=gha,scope=release-mta-arm64'],
		});
		expect(bake.target['clamav']).toMatchObject({
			context: 'docker',
			dockerfile: 'clamav.Dockerfile',
		});
	});
});
