/**
 * A stored instant as the wall-clock value a `datetime-local` input shows.
 * The input has no zone and `new Date(value)` reads it as local time, so it must
 * be rendered in local time too; `toISOString()` would show UTC and shift the
 * instant by the zone offset on every save.
 */
export function toLocalInputValue(instant: number): string {
	const d = new Date(instant);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
