/** Campaigns (`/api/v1/campaigns`) and the media library (`/api/v1/media`). */

import { z } from 'zod';
import { requestBody, requiredString } from './common';
import { TEMPLATE_NAME_MAX_LENGTH, TEMPLATE_SUBJECT_MAX_LENGTH } from './templates';
import {
	CAMPAIGN_PAUSE_REASONS,
	CAMPAIGN_STATUSES,
	MAX_MEDIA_UPLOAD_BYTES,
	MEDIA_UPLOAD_TYPES,
} from './types';

const isoTimestamp = z.string().meta({ description: 'ISO 8601 timestamp.' });

const audienceError =
	'audience must be { kind: "topic", topicId } or { kind: "segment", segmentId }';

const campaignAudienceSchema = z
	.discriminatedUnion(
		'kind',
		[
			z.object({
				kind: z.literal('topic'),
				topicId: z.string({ error: 'audience.topicId must be a topic ID' }),
			}),
			z.object({
				kind: z.literal('segment'),
				segmentId: z.string({ error: 'audience.segmentId must be a segment ID' }),
			}),
		],
		{ error: audienceError }
	)
	.meta({
		description: 'Who it goes to: the subscribers of a topic, or the contacts a segment matches.',
	});

export const campaignSchema = z.strictObject({
	id: z.string(),
	name: z.string(),
	status: z.enum(CAMPAIGN_STATUSES),
	pause: z
		.strictObject({
			reason: z.enum(CAMPAIGN_PAUSE_REASONS),
			pausedAt: isoTimestamp,
			sent: z.number().int().meta({
				description:
					'Mail sent when it paused. For a pause on its own numbers, counted since it was last resumed.',
			}),
			count: z.number().int().meta({
				description: 'Complaints or refused addresses among it; 0 when a person paused it.',
			}),
		})
		.nullable()
		.meta({
			description:
				'Set while a sending campaign is paused: by itself, because too many recipients reported it as spam or too many addresses were refused, or by a person (`manual`). A person resumes it in the app.',
		}),
	restCancelled: z
		.strictObject({
			cancelledAt: isoTimestamp,
			notSent: z.number().int().nullable().meta({
				description: 'How many recipients did not get the mail, or null while they are counted.',
			}),
		})
		.nullable()
		.meta({
			description:
				'Set when a person cancelled the rest of the campaign while it was being sent. The status is `sending` until the last mail is settled, then `sent`. A campaign cancelled before it started has the status `cancelled` instead.',
		}),
	templateId: z.string().nullable(),
	subject: z
		.string()
		.nullable()
		.meta({ description: "Replaces the template's subject, or null to use that one." }),
	fromName: z.string().nullable(),
	fromEmail: z.string().nullable(),
	replyTo: z.string().nullable(),
	audience: z
		.discriminatedUnion('kind', [
			z.strictObject({ kind: z.literal('topic'), topicId: z.string() }),
			z.strictObject({ kind: z.literal('segment'), segmentId: z.string() }),
		])
		.nullable(),
	scheduledAt: isoTimestamp.nullable(),
	sentAt: isoTimestamp.nullable(),
	createdAt: isoTimestamp,
	updatedAt: isoTimestamp,
});

const campaignName = requiredString('name is required', 'name must be a string')
	.max(TEMPLATE_NAME_MAX_LENGTH, {
		error: `name must be at most ${TEMPLATE_NAME_MAX_LENGTH} characters`,
	})
	.refine((name) => name.trim() !== '', { error: 'name is required' });

const clearable = (name: string) =>
	z.string({ error: `${name} must be a string or null` }).nullish();

const campaignFields = {
	templateId: clearable('templateId'),
	subject: z
		.string({ error: 'subject must be a string or null' })
		.max(TEMPLATE_SUBJECT_MAX_LENGTH, {
			error: `subject must be at most ${TEMPLATE_SUBJECT_MAX_LENGTH} characters`,
		})
		.nullish(),
	fromName: clearable('fromName'),
	fromEmail: clearable('fromEmail'),
	replyTo: clearable('replyTo'),
	audience: campaignAudienceSchema.nullish(),
};

export const createCampaignRequestSchema = requestBody({ name: campaignName, ...campaignFields });

export const updateCampaignRequestSchema = requestBody({
	name: campaignName.optional(),
	...campaignFields,
});

export const mediaAssetSchema = z.strictObject({
	id: z.string(),
	filename: z.string(),
	contentType: z.string(),
	size: z.number().int().meta({ description: 'Size in bytes.' }),
	url: z.string().meta({
		description:
			"The public address an image block's src takes. For an image that not every mail app shows, such as WebP, this is the PNG or JPEG copy made for emails, once the app has made one. contentType and size describe the same file.",
	}),
	alt: z.string().nullable(),
	createdAt: isoTimestamp,
});

export const uploadMediaRequestSchema = requestBody({
	filename: requiredString('filename is required', 'filename must be a string').max(255, {
		error: 'filename must be at most 255 characters',
	}),
	contentType: z.enum(MEDIA_UPLOAD_TYPES, {
		error: `contentType must be one of ${MEDIA_UPLOAD_TYPES.join(', ')}`,
	}),
	contentBase64: requiredString(
		'contentBase64 is required',
		'contentBase64 must be a base64 string'
	).meta({
		description: `The image's bytes in base64, at most ${MAX_MEDIA_UPLOAD_BYTES / 1_000_000} MB before encoding.`,
	}),
	alt: z
		.string({ error: 'alt must be a string' })
		.max(1000, { error: 'alt must be at most 1000 characters' })
		.optional(),
});
