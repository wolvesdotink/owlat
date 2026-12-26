import { api } from '@owlat/api';
import type { EmailBuilderBrand } from '@owlat/email-builder';
import {
	DEFAULT_BRAND_KIT_DESIGN,
	brandKitEmailTheme,
	senderPostalAddress,
} from '@owlat/shared/brandKit';
import type { OrganizationRenderSettings } from '@owlat/email-renderer';
import type { EmailTheme } from '@owlat/shared';
import { currentConversationLinkOrigin } from '~/utils/conversationLinkOrigin';

/**
 * The theme one email is shown with: the brand kit's, with the email's own
 * choice between light only and dark styles where it made one.
 */
export function emailThemeWithChoice(
	theme: EmailTheme,
	isLightOnly: boolean | null | undefined
): EmailTheme {
	return typeof isLightOnly === 'boolean' ? { ...theme, isLightOnly } : theme;
}

/**
 * The organization's email theme and brand kit — the single source for every
 * editor and render surface, so they cannot drift. The theme is the brand
 * kit's projection (`brandKitEmailTheme`), the same one the server renders
 * stored emails with; before the kit loads, and on an instance that never
 * saved one, it is the shared defaults.
 *
 * `renderSettings` is the organization's share of a render
 * (`buildRenderOptions`): that theme, and the address this instance is reached
 * at, which stands for the server's SITE_URL.
 *
 * `brand` is what the email builder takes as `config.brand`: brand swatches in
 * every colour picker, the logo and footer Blocks and "Apply brand kit".
 *
 * `senderAddress` is the company name and postal address the send path puts
 * into the footer of every marketing email; `undefined` while the kit has no
 * address (or has not loaded).
 */
export function useEmailTheme() {
	const { data: brandKit } = useOrganizationQuery(api.workspaces.brandKit.get);
	const emailTheme = computed(() =>
		brandKitEmailTheme(brandKit.value?.design ?? DEFAULT_BRAND_KIT_DESIGN)
	);
	const renderSettings = computed<OrganizationRenderSettings>(() => ({
		theme: emailTheme.value,
		assetBaseUrl: currentConversationLinkOrigin() ?? undefined,
	}));
	const brand = computed<EmailBuilderBrand | undefined>(() =>
		brandKit.value ? { design: brandKit.value.design, logos: brandKit.value.logos } : undefined
	);
	const senderAddress = computed(() => senderPostalAddress(brandKit.value?.design));
	return { emailTheme, renderSettings, brand, senderAddress };
}
