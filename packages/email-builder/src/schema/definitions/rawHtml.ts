import type { BlockAttributeSchema } from '../types';
import { spacingGroup, responsiveGroup } from './_shared';

export const rawHtmlSchema: BlockAttributeSchema = {
	type: 'rawHtml',
	label: 'HTML',
	groups: [
		{
			label: 'Content',
			fields: [
				{
					key: 'html',
					label: 'HTML Code',
					type: 'textarea',
					helpText:
						'Enter HTML. Markup that is not safe in email is removed, including scripts, style elements and Outlook conditional comments. In the preview, Analysis → Validation lists what was removed.',
				},
			],
		},
		spacingGroup,
		responsiveGroup,
	],
};
