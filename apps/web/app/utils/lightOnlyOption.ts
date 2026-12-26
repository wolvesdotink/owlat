/** The three answers to "light only or with dark styles?", as select values. */
export type LightOnlyOption = 'brandKit' | 'light' | 'dark';

/** A stored choice as its option; `null` follows the brand kit. */
export const lightOnlyOption = (isLightOnly: boolean | null): LightOnlyOption =>
	isLightOnly === null ? 'brandKit' : isLightOnly ? 'light' : 'dark';

export const LIGHT_ONLY_BY_OPTION: Readonly<Record<LightOnlyOption, boolean | null>> = {
	brandKit: null,
	light: true,
	dark: false,
};
