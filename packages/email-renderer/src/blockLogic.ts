import type {
	BlockCondition,
	BlockRepeat,
	CommonBlockProperties,
	EditorBlock,
} from '@owlat/shared';
import { MAX_REPEAT_ITEMS, evaluateBlockCondition } from '@owlat/shared/sendRegions';
import { escapeJsonValue } from './sanitize';

/** Maximum total blocks after repeat expansion to prevent resource exhaustion */
const MAX_EXPANDED_BLOCKS = 5000;

/**
 * Expand blocks with repeat configuration into multiple block instances.
 * For each item in the array variable, creates a clone of the block with
 * the item's properties available as {{itemAlias.key}} in text content.
 */
const expandRepeats = (
	blocks: EditorBlock[],
	variableValues: Readonly<Record<string, string>>,
	warn: (message: string) => void
): EditorBlock[] => {
	const result: EditorBlock[] = [];

	for (const block of blocks) {
		const c = block.content as CommonBlockProperties;
		const repeat = c.repeat as BlockRepeat | undefined;

		if (!repeat) {
			result.push(block);
			continue;
		}

		// Parse the array variable (expects JSON-encoded array string)
		const rawValue = variableValues[repeat.variable];
		if (!rawValue) {
			warn(
				`Repeat variable "${repeat.variable}" not found in variableValues — block "${block.id}" skipped.`
			);
			continue;
		}

		// Every entry repeats the block. An object entry's own keys fill
		// {{alias.key}} (each value as text) and its position fills {{$index}};
		// any other entry repeats the block as written.
		let items: readonly unknown[];
		try {
			const parsed: unknown = JSON.parse(rawValue);
			if (!Array.isArray(parsed)) {
				warn(`Repeat variable "${repeat.variable}" is not an array — block "${block.id}" skipped.`);
				continue;
			}
			items = parsed;
		} catch {
			warn(`Repeat variable "${repeat.variable}" is not valid JSON — block "${block.id}" skipped.`);
			continue;
		}

		// Limit items: respect maxItems, but also enforce safety cap
		const limit = Math.min(repeat.maxItems ?? items.length, MAX_REPEAT_ITEMS);
		const limitedItems = items.slice(0, limit);

		if (items.length > limit) {
			warn(
				`Repeat variable "${repeat.variable}" has ${items.length} items but was capped at ${limit} — block "${block.id}".`
			);
		}

		for (let i = 0; i < limitedItems.length; i++) {
			const item = limitedItems[i];
			// Clone the block with a unique ID. We cast through `unknown` because
			// the spread breaks the `type`/`content` discriminator linkage that
			// TS6 enforces more strictly on the EditorBlock union.
			const clonedBlock = {
				...block,
				id: `${block.id}-repeat-${i}`,
				// JSON round-trip instead of structuredClone: editor callers pass Vue
				// reactive proxies, which structuredClone rejects with DataCloneError.
				content: JSON.parse(JSON.stringify(block.content)),
			} as unknown as EditorBlock;

			// Replace {{alias.key}} placeholders in text content
			if (typeof item === 'object' && item !== null) {
				const contentStr = JSON.stringify(clonedBlock.content);
				let replaced = contentStr;
				for (const [key, value] of Object.entries(item)) {
					const placeholder = `{{${repeat.itemAlias}.${key}}}`;
					// Escape value for safe JSON string interpolation to prevent JSON injection
					replaced = replaced.split(placeholder).join(escapeJsonValue(String(value)));
				}
				// Also replace {{$index}} with the iteration index
				replaced = replaced.split('{{$index}}').join(String(i));
				// Guard the re-parse (mirrors the array parse above): a value that
				// still produces invalid JSON after escaping must not throw out of
				// renderEmailHtml and fail the whole recipient — skip this item.
				try {
					clonedBlock.content = JSON.parse(replaced);
				} catch {
					warn(
						`Repeat item ${i} for variable "${repeat.variable}" produced invalid JSON after substitution — item skipped in block "${block.id}".`
					);
					continue;
				}
			}

			// Remove the repeat config from cloned blocks to prevent infinite recursion
			const clonedContent = clonedBlock.content as CommonBlockProperties;
			delete clonedContent.repeat;

			result.push(clonedBlock);

			// Safety: prevent total expanded block count from growing unbounded
			if (result.length > MAX_EXPANDED_BLOCKS) {
				warn(
					`Repeat expansion exceeded ${MAX_EXPANDED_BLOCKS} total blocks — further repeats truncated.`
				);
				return result;
			}
		}
	}

	return result;
};

/**
 * The root Blocks a render without `sendTimeBlockLogic` shows for
 * `variableValues`: repeats written out, Blocks whose condition fails left out.
 * The HTML and the text part both go through here, so neither says something
 * the other hides.
 */
export const resolveBlockLogic = (
	blocks: EditorBlock[],
	variableValues: Readonly<Record<string, string>>,
	warn: (message: string) => void
): EditorBlock[] =>
	expandRepeats(blocks, variableValues, warn).filter((block) => {
		const condition = (block.content as CommonBlockProperties).condition as
			| BlockCondition
			| undefined;
		return !condition || evaluateBlockCondition(condition, variableValues);
	});
