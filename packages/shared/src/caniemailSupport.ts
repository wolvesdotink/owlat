/** Support codes of the Can I Email data: yes, no, partial or buggy, unknown. */
export type CanIEmailCode = 'y' | 'n' | 'a' | 'u';

/** Client versions, such as `16.80`; the others are dates, such as `2024-06`. */
const DATE = /^\d{4}-\d{2}/;

/**
 * The code of the newest version in one client's Can I Email results. The data
 * lists versions oldest first, but a JavaScript object moves whole numbers to
 * the front, so `18` stands before `17.4`; comparing as text would put `2016`
 * after `16.80`.
 */
export const latestSupport = (versions: Readonly<Record<string, string>>): CanIEmailCode | null => {
	const keys = Object.keys(versions);
	let latest = keys.at(-1);
	if (latest === undefined) return null;
	if (!DATE.test(latest)) {
		// A year such as `2019` is a name, not a number to compare with.
		const whole = Math.max(...keys.filter((key) => /^\d{1,3}$/.test(key)).map(Number));
		if (whole > parseFloat(latest)) latest = String(whole);
	}
	const code = versions[latest]!.charAt(0);
	return code === 'y' || code === 'n' || code === 'a' ? code : 'u';
};
