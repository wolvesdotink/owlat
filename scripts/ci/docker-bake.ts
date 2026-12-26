/**
 * The bake file for CI's shared image build (`docker-build-services` in
 * test.yml), on stdout: one target per image the detect job selected, so one
 * Buildx builds them side by side.
 */
import { relative } from 'node:path';
import { parseBuildImages, type BuildImage } from './docker-images';

export function bakeFile(
	images: readonly BuildImage[],
	{ tag, writeCache }: { tag: string; writeCache: boolean }
) {
	const target = (image: BuildImage) => {
		const context = image.context ?? '.';
		const scope = `scope=${image.name}`;
		return {
			context,
			// Bake resolves the Dockerfile from the context, the image list from the root.
			dockerfile: relative(context, image.dockerfile),
			tags: [`owlat-ci-${image.name}:${tag}`],
			// Ignored, with a warning, by an image that declares no such ARG.
			args: { OWLAT_VERSION: '0.0.0-ci' },
			// Only an image that is run afterwards has to reach the Docker daemon.
			output: [image.runtimeSmoke ? 'type=docker' : 'type=cacheonly'],
			'cache-from': [`type=gha,${scope}`],
			'cache-to': writeCache ? [`type=gha,mode=max,${scope}`] : [],
		};
	};
	return {
		group: { default: { targets: images.map((image) => image.name) } },
		target: Object.fromEntries(images.map((image) => [image.name, target(image)])),
	};
}

if (import.meta.main) {
	const images = parseBuildImages(process.env['CI_IMAGES'] ?? '', 'CI_IMAGES');
	if (images.length === 0) throw new Error('CI_IMAGES names no image');
	const tag = process.env['GITHUB_SHA'];
	if (!tag) throw new Error('GITHUB_SHA is not set');
	const file = bakeFile(images, { tag, writeCache: process.env['CI_CACHE_WRITE'] === 'true' });
	process.stdout.write(`${JSON.stringify(file, null, 2)}\n`);
}
