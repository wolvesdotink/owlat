/**
 * The plain types the SDK re-exports and the schemas the server validates
 * with describe the same wire shapes. These are compile-time checks: the
 * package typecheck fails when one side changes without the other.
 */

import { describe, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import type {
	apiErrorResponseSchema,
	cursorPaginationMetaSchema,
	healthStatusSchema,
	jsonPrimitiveSchema,
	paginationMetaSchema,
} from '../common';
import type {
	contactSchema,
	createContactRequestSchema,
	deleteContactResponseSchema,
	updateContactRequestSchema,
} from '../contacts';
import type { brandKitSchema, brandKitUpdateRequestSchema } from '../brandKit';
import type { domainCheckRequestSchema, sendingDomainSetupSchema } from '../domains';
import type { sendEventRequestSchema, sendEventResponseSchema } from '../events';
import type { sendLimitsSchema } from '../limits';
import type { deliveryStatusSchema } from '../status';
import type {
	addContactToTopicRequestSchema,
	addToTopicResponseSchema,
	removeFromTopicResponseSchema,
	topicSchema,
} from '../topics';
import type {
	sendTransactionalRequestSchema,
	sendTransactionalResponseSchema,
	transactionalAttachmentSchema,
	transactionalSendStatusSchema,
} from '../transactional';
import type {
	contentIssueSchema,
	createTransactionalEmailRequestSchema,
	putTransactionalEmailRequestSchema,
	savedBlockRequestSchema,
	savedBlockSchema,
	savedBlockSummarySchema,
	savedBlockUpdateRequestSchema,
	savedBlockWriteResultSchema,
	transactionalEmailSchema,
	transactionalEmailSummarySchema,
	transactionalEmailWriteResultSchema,
} from '../templates';
import type {
	renderRequestSchema,
	renderResultSchema,
	sendTransactionalDryRunSchema,
} from '../render';
import type {
	deletedResourceSchema,
	editBlocksRequestSchema,
	previewLinkSchema,
	templateBlocksResultSchema,
	templateRequestSchema,
	templateSummarySchema,
	transactionalEmailBlocksResultSchema,
} from '../marketingTemplates';
import type {
	campaignSchema,
	createCampaignRequestSchema,
	mediaAssetSchema,
	updateCampaignRequestSchema,
	uploadMediaRequestSchema,
} from '../campaigns';
import type * as T from '../types';
import type {
	deliverabilityAlertRaisedWebhookSchema,
	deliverabilityAlertResolvedWebhookSchema,
} from '../webhooks';

/**
 * A request type agrees with its schema when every value the type allows is
 * accepted (the SDK never sends what the server refuses) and both name the
 * same fields (no field is missing from either side). The type may be
 * narrower: a schema can accept `null` where the SDK never sends it.
 */
type Equal<A, B> =
	(<V>() => V extends A ? 1 : 2) extends <V>() => V extends B ? 1 : 2 ? true : false;
type RequestAgrees<Type, Schema extends z.ZodType> = [Type] extends [z.input<Schema>]
	? Equal<keyof Type, keyof z.input<Schema>> extends true
		? // No defaults or transforms: the decoder hands back the request as sent.
			Equal<z.input<Schema>, z.output<Schema>>
		: 'fields differ'
	: 'type allows what the schema refuses';

describe('schema and type agreement', () => {
	it('responses are exactly their types', () => {
		expectTypeOf<z.output<typeof contactSchema>>().toEqualTypeOf<T.Contact>();
		expectTypeOf<
			z.output<typeof deleteContactResponseSchema>
		>().toEqualTypeOf<T.DeleteContactResponse>();
		expectTypeOf<z.output<typeof sendEventResponseSchema>>().toEqualTypeOf<T.SendEventResponse>();
		expectTypeOf<
			z.output<typeof sendTransactionalResponseSchema>
		>().toEqualTypeOf<T.SendTransactionalResponse>();
		expectTypeOf<
			z.output<typeof transactionalSendStatusSchema>
		>().toEqualTypeOf<T.TransactionalSendStatus>();
		expectTypeOf<z.output<typeof addToTopicResponseSchema>>().toEqualTypeOf<T.AddToTopicResponse>();
		expectTypeOf<
			z.output<typeof removeFromTopicResponseSchema>
		>().toEqualTypeOf<T.RemoveFromTopicResponse>();
		expectTypeOf<z.output<typeof topicSchema>>().toEqualTypeOf<T.Topic>();
		expectTypeOf<z.output<typeof sendingDomainSetupSchema>>().toEqualTypeOf<T.SendingDomainSetup>();
		expectTypeOf<z.output<typeof domainCheckRequestSchema>>().toEqualTypeOf<T.DomainCheckRequest>();
		expectTypeOf<z.output<typeof deliveryStatusSchema>>().toEqualTypeOf<T.DeliveryStatus>();
		expectTypeOf<z.output<typeof sendLimitsSchema>>().toEqualTypeOf<T.SendLimits>();
		expectTypeOf<z.output<typeof healthStatusSchema>>().toEqualTypeOf<T.HealthStatus>();
		expectTypeOf<z.output<typeof paginationMetaSchema>>().toEqualTypeOf<T.PaginationMeta>();
		expectTypeOf<
			z.output<typeof cursorPaginationMetaSchema>
		>().toEqualTypeOf<T.CursorPaginationMeta>();
		expectTypeOf<z.output<typeof apiErrorResponseSchema>>().toEqualTypeOf<T.ApiErrorResponse>();
		expectTypeOf<z.output<typeof jsonPrimitiveSchema>>().toEqualTypeOf<T.JsonPrimitive>();
		expectTypeOf<
			z.output<typeof transactionalEmailSummarySchema>
		>().toEqualTypeOf<T.TransactionalEmailSummary>();
		expectTypeOf<z.output<typeof transactionalEmailSchema>>().toEqualTypeOf<T.TransactionalEmail>();
		expectTypeOf<
			z.output<typeof transactionalEmailWriteResultSchema>
		>().toEqualTypeOf<T.TransactionalEmailWriteResult>();
		expectTypeOf<z.output<typeof contentIssueSchema>>().toEqualTypeOf<T.ContentIssue>();
		expectTypeOf<z.output<typeof savedBlockSummarySchema>>().toEqualTypeOf<T.SavedBlockSummary>();
		expectTypeOf<z.output<typeof savedBlockSchema>>().toEqualTypeOf<T.SavedBlock>();
		expectTypeOf<
			z.output<typeof savedBlockWriteResultSchema>
		>().toEqualTypeOf<T.SavedBlockWriteResult>();
		expectTypeOf<z.output<typeof renderResultSchema>>().toEqualTypeOf<T.RenderResult>();
		expectTypeOf<z.output<typeof brandKitSchema>>().toEqualTypeOf<T.BrandKit>();
		expectTypeOf<z.output<typeof templateSummarySchema>>().toEqualTypeOf<T.TemplateSummary>();
		expectTypeOf<
			z.output<typeof templateBlocksResultSchema>
		>().toEqualTypeOf<T.TemplateBlocksResult>();
		expectTypeOf<
			z.output<typeof transactionalEmailBlocksResultSchema>
		>().toEqualTypeOf<T.TransactionalEmailBlocksResult>();
		expectTypeOf<z.output<typeof previewLinkSchema>>().toEqualTypeOf<T.PreviewLink>();
		expectTypeOf<z.output<typeof deletedResourceSchema>>().toEqualTypeOf<T.DeletedResource>();
		expectTypeOf<z.output<typeof campaignSchema>>().toEqualTypeOf<T.Campaign>();
		expectTypeOf<z.output<typeof mediaAssetSchema>>().toEqualTypeOf<T.MediaAsset>();
		expectTypeOf<
			z.output<typeof sendTransactionalDryRunSchema>
		>().toEqualTypeOf<T.SendTransactionalDryRun>();
	});

	it('requests agree with their types', () => {
		expectTypeOf<
			RequestAgrees<T.CreateContactRequest, typeof createContactRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.UpdateContactRequest, typeof updateContactRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.SendEventRequest, typeof sendEventRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.SendTransactionalRequest, typeof sendTransactionalRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.TransactionalAttachment, typeof transactionalAttachmentSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.AddContactToTopicRequest, typeof addContactToTopicRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.CreateTransactionalEmailRequest, typeof createTransactionalEmailRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.PutTransactionalEmailRequest, typeof putTransactionalEmailRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.SavedBlockInput, typeof savedBlockRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.SavedBlockInput, typeof savedBlockUpdateRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.TemplateInput, typeof templateRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.EditBlocksRequest, typeof editBlocksRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.CreateCampaignRequest, typeof createCampaignRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.UpdateCampaignRequest, typeof updateCampaignRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.UploadMediaRequest, typeof uploadMediaRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.RenderRequest, typeof renderRequestSchema>
		>().toEqualTypeOf<true>();
		expectTypeOf<
			RequestAgrees<T.BrandKitInput, typeof brandKitUpdateRequestSchema>
		>().toEqualTypeOf<true>();
	});

	it('template variables hold primitives and flat lists, event properties primitives only', () => {
		type Variables = NonNullable<T.SendTransactionalRequest['dataVariables']>;
		type Properties = NonNullable<T.SendEventRequest['eventProperties']>;
		expectTypeOf<{ a: string; b: number; c: boolean; d: null }>().toExtend<Variables>();
		expectTypeOf<{ nested: { a: string } }>().not.toExtend<Variables>();
		expectTypeOf<{
			list: string[];
			lines: { name: string; qty: number }[];
		}>().toExtend<Variables>();
		expectTypeOf<{ lines: { product: { id: number } }[] }>().not.toExtend<Variables>();
		expectTypeOf<{ list: string[][] }>().not.toExtend<Variables>();
		expectTypeOf<{ nested: { a: string } }>().not.toExtend<Properties>();
		expectTypeOf<{ list: number[] }>().not.toExtend<Properties>();
	});

	it('a read transactional email is accepted as a write: the export is the import', () => {
		expectTypeOf<T.TransactionalEmail>().toExtend<T.PutTransactionalEmailRequest>();
		expectTypeOf<T.SavedBlock>().toExtend<T.SavedBlockInput>();
	});

	it('a contact source includes inbound', () => {
		expectTypeOf<'inbound'>().toExtend<T.ContactSource>();
	});

	it('webhook payloads are exactly their types', () => {
		expectTypeOf<
			z.output<typeof deliverabilityAlertRaisedWebhookSchema>
		>().toEqualTypeOf<T.DeliverabilityAlertRaisedWebhook>();
		expectTypeOf<
			z.output<typeof deliverabilityAlertResolvedWebhookSchema>
		>().toEqualTypeOf<T.DeliverabilityAlertResolvedWebhook>();
	});
});
