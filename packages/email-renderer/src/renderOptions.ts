import type { EmailTheme, VariableType } from '@owlat/shared';
import { languageDirection } from '@owlat/shared/languageDirection';
import type { RenderOptions } from './types';

/**
 * What a render takes from the email itself. Every field is required, so a
 * caller that has no value for one writes `undefined` instead of leaving it out.
 */
export interface EmailRenderSource {
	variableType: VariableType;
	/**
	 * BCP 47 tag of the language this render's text is in; it also sets the
	 * direction. `null` when nobody knows it (see `RenderOptions.lang`).
	 */
	language: string | null | undefined;
	/** The inbox preview line, rendered as the hidden preheader. */
	previewText: string | undefined;
	/**
	 * The email's own choice between light only and dark styles; `undefined`
	 * leaves it to the brand kit (`EmailTheme.isLightOnly`).
	 */
	isLightOnly: boolean | undefined;
}

/** What a render takes from the organisation's settings. */
export interface OrganizationRenderSettings {
	/** The brand kit's projection (`brandKitEmailTheme`). */
	theme: EmailTheme | undefined;
	/** The web app's public origin; see `RenderOptions.assetBaseUrl`. */
	assetBaseUrl: string | undefined;
}

/** What a caller may still choose for one render: a preview's settings, warnings, output form. */
export type RenderOptionExtras = Omit<
	RenderOptions,
	'variableType' | 'lang' | 'preheaderText' | 'isLightOnly' | keyof OrganizationRenderSettings
>;

/**
 * The renderer options for an email of an organisation. Every caller of
 * `renderEmailHtml` outside this package builds its options here, so an email
 * renders the same wherever it is rendered: `RenderOptions` itself is all
 * optional and says nothing when a caller forgets the theme or the language.
 */
export function buildRenderOptions(
	email: EmailRenderSource,
	organization: OrganizationRenderSettings,
	extras: RenderOptionExtras = {}
): RenderOptions {
	return {
		...extras,
		theme: organization.theme,
		assetBaseUrl: organization.assetBaseUrl,
		variableType: email.variableType,
		lang: email.language,
		direction: extras.direction ?? languageDirection(email.language),
		preheaderText: email.previewText,
		isLightOnly: email.isLightOnly,
	};
}
