/**
 * The two image lists. `.github/docker-images.json` is what CI builds: each
 * entry names the workspace package and Dockerfile its selection matches on,
 * and keeps the rest (build context, smoke flags) for the builds it is written
 * back out to. `shared` images build together on one runner (docker-bake.ts). `docker/images.json` is what a release publishes; the
 * release notes list its names and alias promotion reads which images the root
 * compose file pins.
 */
import { readFileSync } from 'node:fs';
import { arrayOf, boolean, decodeJson, object, optional, string } from '../json';
const decodeBuildImages = arrayOf(
	object({
		name: string,
		package: string,
		dockerfile: string,
		context: optional(string),
		shared: optional(boolean),
		runtimeSmoke: optional(boolean),
	})
);

export type BuildImage = ReturnType<typeof decodeBuildImages>[number];

/** A CI build list, every entry's other fields kept. */
export function parseBuildImages(text: string, label: string): BuildImage[] {
	return decodeJson(text, decodeBuildImages, label);
}

/** The CI build list at `path`. */
export function readDockerImages(path: string): BuildImage[] {
	return parseBuildImages(readFileSync(path, 'utf8'), path);
}

const decodePublishedImages = arrayOf(object({ name: string, rootCompose: optional(string) }));

type PublishedImage = ReturnType<typeof decodePublishedImages>[number];

/** A release's published image list (`docker/images.json` at its tag). */
export function parsePublishedImages(text: string, label: string): PublishedImage[] {
	return decodeJson(text, decodePublishedImages, label);
}
