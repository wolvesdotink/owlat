/**
 * Partitions `docker/images.json` into parallel release build groups and writes
 * a Docker Buildx Bake file for one group and target platform. Heavy images
 * keep a dedicated runner per architecture; fast images share one Bake runner
 * per architecture so a release stays under GitHub's public concurrency cap.
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { arrayOf, decodeJson, object, string } from '../json';

export interface ReleaseImage {
	readonly name: string;
	readonly dockerfile: string;
	readonly context: string;
	readonly title: string;
	readonly description: string;
	readonly rootCompose: string;
}

export interface ReleaseBuildGroup {
	readonly id: string;
	readonly images: readonly ReleaseImage[];
}

/** Images whose builds take minutes and warrant a runner of their own per arch. */
const DEDICATED_RELEASE_IMAGES = new Set(['web', 'convex-deploy', 'decision-local']);

const decodeReleaseImages = arrayOf(
	object({
		name: string,
		dockerfile: string,
		context: string,
		title: string,
		description: string,
		rootCompose: string,
	})
);

export function parseReleaseImages(text: string, label: string): ReleaseImage[] {
	return decodeJson(text, decodeReleaseImages, label);
}

export function groupReleaseImages(images: readonly ReleaseImage[]): ReleaseBuildGroup[] {
	const dedicated: ReleaseBuildGroup[] = [];
	const shared: ReleaseImage[] = [];
	for (const image of images) {
		if (DEDICATED_RELEASE_IMAGES.has(image.name)) {
			dedicated.push({ id: image.name, images: [image] });
		} else {
			shared.push(image);
		}
	}
	return shared.length > 0 ? [...dedicated, { id: 'services', images: shared }] : dedicated;
}

export interface ReleaseBakeOptions {
	readonly imagePrefix: string;
	readonly platform: string;
	readonly version: string;
	readonly gitSha: string;
	readonly buildDate: string;
	readonly sourceUrl: string;
}

export function releaseBakeFile(
	images: readonly ReleaseImage[],
	{ imagePrefix, platform, version, gitSha, buildDate, sourceUrl }: ReleaseBakeOptions
) {
	if (images.length === 0) throw new Error('Release bake group names no image');
	const arch = platform.replace(/^linux\//, '');
	const target = (image: ReleaseImage) => {
		const context = image.context || '.';
		return {
			context,
			dockerfile: relative(context, image.dockerfile),
			platforms: [platform],
			tags: [`${imagePrefix}/${image.name}`],
			labels: {
				'org.opencontainers.image.title': image.title,
				'org.opencontainers.image.description': image.description,
				'org.opencontainers.image.source': sourceUrl,
				'org.opencontainers.image.revision': gitSha,
				'org.opencontainers.image.version': version,
				'org.opencontainers.image.created': buildDate,
			},
			args: {
				OWLAT_VERSION: version,
				OWLAT_GIT_SHA: gitSha,
				OWLAT_BUILD_DATE: buildDate,
			},
			output: ['type=image,push-by-digest=true,name-canonical=true,push=true'],
			attest: ['type=provenance,mode=max', 'type=sbom'],
			'cache-from': [
				`type=gha,scope=${image.name}`,
				`type=gha,scope=release-${image.name}-${arch}`,
			],
		};
	};
	return {
		group: { default: { targets: images.map((image) => image.name) } },
		target: Object.fromEntries(images.map((image) => [image.name, target(image)])),
	};
}

function requiredEnv(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

if (import.meta.main) {
	const mode = process.argv[2];
	if (mode === 'groups') {
		const path = process.argv[3] ?? 'docker/images.json';
		const images = parseReleaseImages(readFileSync(path, 'utf8'), path);
		process.stdout.write(`${JSON.stringify(groupReleaseImages(images))}\n`);
	} else if (mode === 'bake') {
		const images = parseReleaseImages(requiredEnv('RELEASE_GROUP_IMAGES'), 'RELEASE_GROUP_IMAGES');
		const file = releaseBakeFile(images, {
			imagePrefix: requiredEnv('IMAGE_PREFIX'),
			platform: requiredEnv('PLATFORM'),
			version: requiredEnv('OWLAT_VERSION'),
			gitSha: requiredEnv('OWLAT_GIT_SHA'),
			buildDate: requiredEnv('OWLAT_BUILD_DATE'),
			sourceUrl: requiredEnv('SOURCE_URL'),
		});
		process.stdout.write(`${JSON.stringify(file, null, 2)}\n`);
	} else {
		console.error('usage: bun scripts/ci/release-bake.ts <groups [manifest] | bake>');
		process.exit(2);
	}
}
