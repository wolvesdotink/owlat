/**
 * Marketing templates (`/api/v1/templates`), the block edits templates and
 * transactional emails share, preview links and the answer to a delete.
 *
 * The schemas check shape only. The block content itself, and whether a block
 * edit can be carried out on the stored blocks, are the server's own checks.
 */

import { z } from 'zod';
import { requestBody } from './common';
import {
	contentIssueSchema,
	emailBlockInputSchema,
	emailBlockSchema,
	languageCode,
	lightOnlyDescription,
	savedBlockSchema,
	templateContentShape,
	TEMPLATE_SUBJECT_MAX_LENGTH,
	transactionalEmailWriteResultSchema,
	translatedBlockTextSchema,
	translatedBlocksInputSchema,
} from './templates';
import { MAX_BLOCK_OPERATIONS, TEMPLATE_KINDS, TEMPLATE_STATUSES } from './types';

const isoTimestamp = z.string().meta({ description: 'ISO 8601 timestamp.' });

const templateSummaryShape = {
	id: savedBlockSchema.shape.id,
	name: z.string(),
	type: z.enum(TEMPLATE_KINDS).meta({
		description: 'Which kind of email the template is for. The API creates marketing templates.',
	}),
	status: z.enum(TEMPLATE_STATUSES),
	subject: z
		.string()
		.meta({ description: 'The default-language subject. A campaign can override it.' }),
	previewText: z.string().meta({ description: 'The text an inbox shows after the subject.' }),
	defaultLanguage: z.string(),
	languages: z.array(z.string()).meta({
		description: 'Every language the template has, the default language first.',
	}),
	revision: z.number().int().meta({
		description:
			'The content revision, advanced by every write to the content. Send it as If-Match to refuse a write when the template changed after you read it.',
	}),
	publishedAt: z
		.string()
		.nullable()
		.meta({ description: 'ISO 8601 timestamp of the last publish, or null while not published.' }),
	createdAt: isoTimestamp,
	updatedAt: isoTimestamp,
};

export const templateSummarySchema = z.strictObject(templateSummaryShape);

export const templateTranslationSchema = z.strictObject({
	subject: z
		.string()
		.nullable()
		.meta({ description: 'The subject in this language, or null to use the default subject.' }),
	previewText: z.string().nullable().meta({
		description: 'The preview text in this language, or null to use the default one.',
	}),
	blocks: z.record(z.string(), translatedBlockTextSchema).meta({
		description: "Each block's translated text, keyed by the block's id.",
	}),
});

export const templateSchema = z.strictObject({
	...templateSummaryShape,
	blocks: z.array(emailBlockSchema),
	translations: z
		.record(z.string(), templateTranslationSchema)
		.meta({ description: 'The other languages, keyed by language code.' }),
	isLightOnly: z.boolean().nullable().meta({ description: lightOnlyDescription }),
});

const previewText = z
	.string({ error: 'previewText must be a string' })
	.max(TEMPLATE_SUBJECT_MAX_LENGTH, {
		error: `previewText must be at most ${TEMPLATE_SUBJECT_MAX_LENGTH} characters`,
	});

/** Every editable field of a template; a write replaces them all. */
export const templateRequestSchema = requestBody({
	...templateContentShape,
	previewText: previewText.optional(),
	translations: z
		.record(
			languageCode('A translation must be keyed by a language code'),
			z.object(
				{
					subject: z.string({ error: 'A translation subject must be a string' }).nullish(),
					previewText: z.string({ error: 'A translation previewText must be a string' }).nullish(),
					blocks: translatedBlocksInputSchema,
				},
				{ error: 'Each translation must be an object' }
			),
			{ error: 'translations must be an object keyed by language code' }
		)
		.optional(),
});

export const templateWriteResultSchema = z.strictObject({
	template: templateSchema,
	issues: z.array(contentIssueSchema).meta({
		description: 'Warnings and notes about the stored content. Errors refuse the write instead.',
	}),
});

const position = (name: string) =>
	z
		.number({ error: `${name} must be a number` })
		.int()
		.min(0, {
			error: `${name} must be a whole number from 0`,
		});

const blockPositionSchema = z
	.object(
		{
			before: z
				.string({ error: 'before must be a block id' })
				.optional()
				.meta({ description: 'Put it before the block with this id.' }),
			after: z
				.string({ error: 'after must be a block id' })
				.optional()
				.meta({ description: 'Put it after the block with this id.' }),
			inside: z.string({ error: 'inside must be a block id' }).optional().meta({
				description:
					'Put it in the columns, container, hero or accordion block with this id, at index in its list.',
			}),
			list: position('list').optional().meta({
				description:
					'With inside: which column or accordion section, counted from 0. Defaults to 0.',
			}),
			index: position('index').optional().meta({
				description:
					'Counted from 0, in the list inside names or at the top level. Defaults to the end.',
			}),
		},
		{ error: 'position must be an object' }
	)
	.refine(
		(value) =>
			[value.before, value.after, value.inside].filter((id) => id !== undefined).length <= 1,
		{ error: 'position takes only one of before, after and inside' }
	)
	.refine(
		(value) =>
			(value.before === undefined && value.after === undefined) || value.index === undefined,
		{ error: 'position.index goes with inside or stands alone' }
	)
	.refine((value) => value.inside !== undefined || value.list === undefined, {
		error: 'position.list needs inside',
	})
	.meta({
		description:
			'Where the block goes: before or after a block, inside a block that holds blocks, or at an index of the top level.',
	});

const blockId = z
	.string({ error: 'blockId must be a string' })
	.min(1, { error: 'blockId is required' });

const operationSchemas = [
	z
		.object({
			op: z.literal('update'),
			blockId,
			content: z.record(z.string(), z.unknown(), { error: 'content must be an object' }),
		})
		.meta({
			description:
				"Change some fields of a block's content. The other fields keep their value; a field set to null is removed. Lists and objects are replaced whole.",
		}),
	z
		.object({ op: z.literal('replace'), blockId, block: emailBlockInputSchema })
		.meta({ description: "Put another block in a block's place. It keeps the block's id." }),
	z
		.object({
			op: z.literal('insert'),
			blocks: z
				.array(emailBlockInputSchema, { error: 'blocks must be an array' })
				.min(1, { error: 'insert needs at least one block' }),
			position: blockPositionSchema.optional(),
		})
		.meta({ description: 'Add blocks, by default at the end. A block without an id gets one.' }),
	z
		.object({
			op: z.literal('insert_saved_block'),
			savedBlockId: z.string({ error: 'savedBlockId must be a string' }),
			linked: z.boolean({ error: 'linked must be a boolean' }).optional().meta({
				description:
					'true, the default: the copy follows later changes of the saved block and sits at the top level. false: a copy to edit on its own.',
			}),
			position: blockPositionSchema.optional(),
		})
		.meta({ description: 'Add the blocks of a saved block, by default at the end.' }),
	z
		.object({ op: z.literal('move'), blockId, position: blockPositionSchema })
		.meta({ description: 'Move a block. A linked saved block moves as a whole.' }),
	z.object({ op: z.literal('remove'), blockId }).meta({
		description:
			'Remove a block with everything in it. A linked saved block is removed as a whole.',
	}),
	z.object({ op: z.literal('detach'), blockId }).meta({
		description:
			'Turn a linked saved block into ordinary blocks of this email, which can then be edited.',
	}),
] as const;

export const editBlocksRequestSchema = requestBody({
	operations: z
		.array(
			z.discriminatedUnion('op', operationSchemas, {
				error:
					'Each operation needs an op: update, replace, insert, insert_saved_block, move, remove or detach',
			}),
			{ error: 'operations must be an array' }
		)
		.min(1, { error: 'operations needs at least one entry' })
		.max(MAX_BLOCK_OPERATIONS, {
			error: `operations takes at most ${MAX_BLOCK_OPERATIONS} entries`,
		}),
});

const operationResultsSchema = z
	.array(z.strictObject({ op: z.string(), blockIds: z.array(z.string()) }))
	.meta({
		description:
			'One entry per operation, in order, with the ids of the blocks it changed, added, moved or removed.',
	});

export const templateBlocksResultSchema = z.strictObject({
	...templateWriteResultSchema.shape,
	operations: operationResultsSchema,
});

export const transactionalEmailBlocksResultSchema = z.strictObject({
	...transactionalEmailWriteResultSchema.shape,
	operations: operationResultsSchema,
});

export const previewLinkSchema = z.strictObject({
	url: z.string().meta({
		description: 'The page. Anyone with this address can open it until it expires.',
	}),
	expiresAt: isoTimestamp,
});

export const deletedResourceSchema = z.strictObject({ id: z.string(), deleted: z.boolean() });
