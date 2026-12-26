import type { BlockAttributeSchema } from '../types';
import {
	backgroundColorField,
	borderGroup,
	borderRadiusField,
	darkModeGroup,
	responsiveGroup,
	spacingGroup,
} from './_shared';

export const columnsSchema: BlockAttributeSchema = {
	type: 'columns',
	label: 'Columns',
	groups: [
		{
			label: 'Layout',
			fields: [
				{
					key: 'columnCount',
					label: 'Columns',
					type: 'select',
					toolbar: true,
					options: [
						{ label: '1', value: 1 },
						{ label: '2', value: 2 },
						{ label: '3', value: 3 },
						{ label: '4', value: 4 },
						{ label: '5', value: 5 },
					],
				},
				{
					key: 'ratio',
					label: 'Ratio',
					type: 'select',
					options: [
						{ label: 'Equal', value: 'equal' },
						{ label: 'Left Wide', value: 'left-wide' },
						{ label: 'Right Wide', value: 'right-wide' },
						{ label: 'Left Narrow', value: 'left-narrow' },
						{ label: 'Right Narrow', value: 'right-narrow' },
					],
				},
				{ key: 'columnWidths', label: 'Column Widths', type: 'columnWidths' },
				{ key: 'columnGap', label: 'Column Gap', type: 'number', min: 0, max: 40, unit: 'px' },
				{
					key: 'verticalAlign',
					label: 'Vertical Align',
					type: 'select',
					options: [
						{ label: 'Top', value: 'top' },
						{ label: 'Middle', value: 'middle' },
						{ label: 'Bottom', value: 'bottom' },
					],
				},
				{
					key: 'direction',
					label: 'Direction',
					type: 'select',
					options: [
						{ label: 'LTR', value: 'ltr' },
						{ label: 'RTL', value: 'rtl' },
					],
				},
			],
		},
		{
			label: 'Mobile',
			collapsed: true,
			fields: [
				{ key: 'mobileStacking', label: 'Stack on Mobile', type: 'toggle' },
				{
					key: 'mobileStackOrder',
					label: 'Mobile Stack Order',
					type: 'select',
					options: [
						{ label: 'Normal', value: 'normal' },
						{ label: 'Reverse', value: 'reverse' },
					],
					showWhen: { key: 'mobileStacking', value: true },
				},
			],
		},
		{
			label: 'Style',
			fields: [
				backgroundColorField,
				{
					key: 'columnStyles.backgroundColor',
					label: 'Column Backgrounds',
					type: 'columnColor',
				},
				borderRadiusField,
			],
		},
		spacingGroup,
		borderGroup,
		{
			...darkModeGroup,
			fields: [
				...darkModeGroup.fields,
				{
					key: 'columnStyles.darkBackgroundColor',
					label: 'Dark Column Backgrounds',
					type: 'columnColor',
				},
				{
					key: 'columnStyles.darkTextColor',
					label: 'Dark Column Text Colors',
					type: 'columnColor',
				},
			],
		},
		responsiveGroup,
	],
};
