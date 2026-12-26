import { SOCIAL_PLATFORMS } from '@owlat/shared';
import type { BlockAttributeSchema } from '../types';
import { backgroundColorField, sharedGroupsNoBorderRadius } from './_shared';

export const socialSchema: BlockAttributeSchema = {
	type: 'social',
	label: 'Social Icons',
	groups: [
		{
			label: 'Links',
			fields: [
				{
					key: 'links',
					label: 'Social Links',
					type: 'array',
					itemSchema: [
						{
							key: 'platform',
							label: 'Platform',
							type: 'select',
							options: Object.entries(SOCIAL_PLATFORMS).map(([value, m]) => ({
								value,
								label: m.editorLabel ?? m.label,
							})),
						},
						{ key: 'url', label: 'URL', type: 'url' },
						{ key: 'enabled', label: 'Enabled', type: 'toggle' },
						{
							key: 'iconUrl',
							label: 'Custom Icon',
							type: 'image',
							placeholder: 'Optional custom icon URL',
						},
						{
							key: 'darkIconUrl',
							label: 'Dark Mode Icon',
							type: 'image',
							placeholder: 'Optional icon URL for dark mode',
						},
					],
					itemDefault: () => ({ platform: 'twitter', url: '', enabled: true }),
				},
			],
		},
		{
			label: 'Style',
			fields: [
				// No field for `iconStyle` or `iconColor`: the hosted icons are images in
				// one style with fixed colours, so neither could change the email.
				{ key: 'iconSize', label: 'Icon Size', type: 'number', min: 16, max: 128, unit: 'px' },
				{ key: 'iconSpacing', label: 'Icon Spacing', type: 'number', min: 0, max: 32, unit: 'px' },
				{ key: 'align', label: 'Alignment', type: 'align' },
				{
					key: 'mode',
					label: 'Layout',
					type: 'select',
					options: [
						{ label: 'Horizontal', value: 'horizontal' },
						{ label: 'Vertical', value: 'vertical' },
					],
				},
				{ key: 'showLabels', label: 'Show Labels', type: 'toggle' },
				backgroundColorField,
			],
		},
		...sharedGroupsNoBorderRadius,
	],
};
