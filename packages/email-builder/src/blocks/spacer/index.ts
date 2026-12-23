import { MoveVerticalIcon } from '@coolicons/vue';
import type { EditorModule } from '../_module';
import type { SpacerBlockContent } from '../../types';
import { moduleFor } from '@owlat/email-renderer';
import { defaultMargin } from '../../defaults';
import { spacerSchema } from '../../schema/definitions/spacer';

export const spacerEditor: EditorModule<'spacer'> = {
	type: 'spacer',
	label: 'Spacer',
	icon: MoveVerticalIcon,
	schema: spacerSchema,
	slashCommand: {
		name: 'Spacer',
		description: 'Vertical spacing',
		category: 'layout',
		aliases: ['space', 'gap'],
	},
	canBeInColumn: true,
	canBeInContainer: true,
	// No padding: the height alone is the size of the gap.
	createDefault: (theme) =>
		({
			...moduleFor('spacer')!.createDefault!(theme),
			paddingTop: 0,
			paddingRight: 0,
			paddingBottom: 0,
			paddingLeft: 0,
			...defaultMargin,
		}) as SpacerBlockContent,
	createDefaultColumnItem: () => ({ height: 16 }) as SpacerBlockContent,
};
