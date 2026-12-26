/**
 * Campaigns (`/api/v1/campaigns`) and the media library (`/api/v1/media`).
 * Plain TypeScript, re-exported by `types.ts`; see there for why.
 */

/** Where a campaign stands. */
export const CAMPAIGN_STATUSES = [
	'draft',
	'pending_review',
	'scheduled',
	'sending',
	'sent',
	'cancelled',
] as const;

/** Where a campaign stands. */
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** Who a campaign goes to: the subscribers of a topic, or the contacts a segment matches. */
export type CampaignAudience =
	| { kind: 'topic'; topicId: string }
	| { kind: 'segment'; segmentId: string };

/**
 * Why a sending campaign is paused: it paused itself on spam complaints or
 * refused addresses, or a person paused it (`manual`).
 */
export const CAMPAIGN_PAUSE_REASONS = ['complaints', 'address_refusals', 'manual'] as const;

/**
 * Why a sending campaign is paused: it paused itself on spam complaints or
 * refused addresses, or a person paused it (`manual`).
 */
export type CampaignPauseReason = (typeof CAMPAIGN_PAUSE_REASONS)[number];

/** A sending campaign that is paused and waits for a person to resume it in the app. */
export interface CampaignPause {
	reason: CampaignPauseReason;
	/** ISO 8601 timestamp. */
	pausedAt: string;
	/**
	 * Mail sent when it paused. For a pause on its own numbers, counted since it
	 * was last resumed.
	 */
	sent: number;
	/** Complaints or refused addresses among it; 0 when a person paused it. */
	count: number;
}

/**
 * A person cancelled the rest of a campaign while it was being sent. Its status
 * is `sending` until the last mail is settled, then `sent`.
 */
export interface CampaignRestCancelled {
	/** ISO 8601 timestamp. */
	cancelledAt: string;
	/** How many recipients did not get the mail, or `null` while they are counted. */
	notSent: number | null;
}

/** A campaign: which template goes to whom, from which sender. */
export interface Campaign {
	id: string;
	name: string;
	status: CampaignStatus;
	/** Set while a `sending` campaign is paused, else `null`. */
	pause: CampaignPause | null;
	/** Set when a person cancelled the rest of the campaign while it was being sent, else `null`. */
	restCancelled: CampaignRestCancelled | null;
	/** The template it sends, or `null` while none is chosen. */
	templateId: string | null;
	/** Replaces the template's subject, or `null` to use that one. */
	subject: string | null;
	fromName: string | null;
	fromEmail: string | null;
	replyTo: string | null;
	audience: CampaignAudience | null;
	/** ISO 8601 timestamp of the scheduled start, or `null`. */
	scheduledAt: string | null;
	/** ISO 8601 timestamp of when it was sent, or `null`. */
	sentAt: string | null;
	/** ISO 8601 timestamp. */
	createdAt: string;
	/** ISO 8601 timestamp. */
	updatedAt: string;
}

/** `PUT /api/v1/campaigns/{id}`. A field left out keeps its value, `null` clears it. */
export interface UpdateCampaignRequest {
	name?: string;
	templateId?: string | null;
	subject?: string | null;
	fromName?: string | null;
	/** An address the workspace allows as a campaign sender. */
	fromEmail?: string | null;
	replyTo?: string | null;
	audience?: CampaignAudience | null;
}

/** `POST /api/v1/campaigns`. */
export interface CreateCampaignRequest extends UpdateCampaignRequest {
	name: string;
}

/** The image types an upload takes. */
export const MEDIA_UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** An image type an upload takes. */
export type MediaUploadType = (typeof MEDIA_UPLOAD_TYPES)[number];

/** Most bytes one uploaded image may have, before base64. */
export const MAX_MEDIA_UPLOAD_BYTES = 5_000_000;

/** A file in the media library. */
export interface MediaAsset {
	id: string;
	filename: string;
	contentType: string;
	/** Size in bytes. */
	size: number;
	/**
	 * The public address an image block's `src` takes. For an image that not every
	 * mail app shows, such as WebP, this is the PNG or JPEG copy made for emails,
	 * once the app has made one. `contentType` and `size` describe the same file.
	 */
	url: string;
	/** Description for people who cannot see the image, or `null`. */
	alt: string | null;
	/** ISO 8601 timestamp. */
	createdAt: string;
}

/** `POST /api/v1/media`. */
export interface UploadMediaRequest {
	filename: string;
	contentType: MediaUploadType;
	/** The file's bytes in base64. */
	contentBase64: string;
	alt?: string;
}
