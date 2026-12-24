// @vitest-environment happy-dom

/** The builder's colour field stores colours only, in the notation emails use. */
import { mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import ColorField from '../ColorField.vue';

const TEXT = 'input[type="text"]';

/** The field on a stored value, as the property panel holds it. */
function mountField(initial: string) {
	const stored = ref(initial);
	const addRecentColor = vi.fn();
	const field = mount(
		defineComponent(
			() => () =>
				h(ColorField, { value: stored.value, onUpdate: (v: string) => (stored.value = v) })
		),
		{ global: { provide: { addRecentColor } } }
	);
	const input = field.get<HTMLInputElement>(TEXT);
	// `setValue` would also fire `change`, which a browser sends on blur or Enter.
	const type = async (text: string) => {
		input.element.value = text;
		await input.trigger('input');
	};
	const leave = async () => input.trigger('change');
	return { stored, field, input, type, leave, addRecentColor };
}

describe('ColorField', () => {
	it.each([
		['teal', '#008080'],
		['rgb(196, 120, 90)', '#c4785a'],
		['hsl(0, 100%, 50%)', '#ff0000'],
		['#ABC', '#aabbcc'],
		['c4785a', '#c4785a'],
		[' #c4785a ', '#c4785a'],
		['rgba(0, 0, 0, 0.5)', 'rgba(0,0,0,0.5)'],
		['#00000080', 'rgba(0,0,0,0.502)'],
		['transparent', 'transparent'],
		['', ''],
	])('stores "%s" as "%s" and shows that on blur', async (typed, expected) => {
		const { stored, input, type, leave, field } = mountField('#123456');
		await type(typed);
		expect(stored.value).toBe(expected);
		expect(input.element.value).toBe(typed);
		await leave();
		expect(input.element.value).toBe(expected);
		expect(field.find('[role="alert"]').exists()).toBe(false);
	});

	it('keeps the stored colour and says what is wrong when the text is no colour', async () => {
		const { stored, input, type, leave, field, addRecentColor } = mountField('#123456');
		await type('blurple');
		expect(stored.value).toBe('#123456');
		// No complaint while the user is still typing.
		expect(field.find('[role="alert"]').exists()).toBe(false);

		await leave();
		expect(stored.value).toBe('#123456');
		expect(input.element.value).toBe('blurple');
		expect(input.attributes('aria-invalid')).toBe('true');
		const alert = field.get('[role="alert"]');
		expect(alert.text()).toContain('This is not a color.');
		expect(input.attributes('aria-describedby')).toBe(alert.attributes('id'));
		expect(addRecentColor).not.toHaveBeenCalled();

		await type('blue');
		expect(stored.value).toBe('#0000ff');
		expect(field.find('[role="alert"]').exists()).toBe(false);
	});

	it('repeats the complaint when the refused text is left as it was', async () => {
		const { input, type, leave, field } = mountField('#123456');
		await type('blurple');
		await leave();
		// Typing a character and deleting it fires no `change`.
		await type('blurple');
		await input.trigger('blur');
		expect(field.find('[role="alert"]').exists()).toBe(true);
	});

	it('goes back to the colour from before the edit, not to a half-typed one', async () => {
		const { stored, type, leave } = mountField('#123456');
		await type('#fff');
		await type('#fffq');
		await leave();
		expect(stored.value).toBe('#123456');
	});

	it('drops the refused text when the value changes elsewhere', async () => {
		const { stored, input, type, leave, field } = mountField('#123456');
		await type('blurple');
		await leave();
		await field.findAll('button[aria-label^="Color "]')[0]!.trigger('click');
		expect(stored.value).toBe('#000000');
		expect(input.element.value).toBe('#000000');
		expect(field.find('[role="alert"]').exists()).toBe(false);
	});

	it('shows a stored value that is no colour without changing it', async () => {
		const { stored, input, leave, field } = mountField('blurple');
		expect(input.element.value).toBe('blurple');
		expect(field.get('[role="alert"]').text()).toContain('This is not a color,');
		await leave();
		expect(stored.value).toBe('blurple');
	});

	it('opens the native picker on the stored colour in any notation', () => {
		const picker = (value: string) =>
			mountField(value).field.get<HTMLInputElement>('input[type="color"]').attributes('value');
		expect(picker('teal')).toBe('#008080');
		expect(picker('rgba(255,0,0,0.5)')).toBe('#ff0000');
		expect(picker('transparent')).toBe('#000000');
	});

	it('marks the swatch of the stored colour in any notation', () => {
		const { field } = mountField('white');
		const pressed = field.findAll('button[aria-pressed="true"]');
		expect(pressed.map((swatch) => swatch.attributes('aria-label'))).toEqual(['Color #ffffff']);
	});
});
