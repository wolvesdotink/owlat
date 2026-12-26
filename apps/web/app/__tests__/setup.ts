/**
 * Vitest setup file for Vue composable tests
 * Mocks Vue auto-imports that Nuxt provides globally
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, expect, vi } from 'vitest';
import { enableAutoUnmountOnce } from '@owlat/ui/__tests__/autoUnmount';
import { installVueWarnGuard } from './vueWarnings';
import {
	ref,
	computed,
	reactive,
	readonly,
	watch,
	watchEffect,
	onMounted,
	onUnmounted,
	onBeforeUnmount,
	nextTick,
	toRef,
	toRefs,
	toValue,
	toRaw,
	unref,
	isRef,
	shallowRef,
	triggerRef,
	getCurrentInstance,
	getCurrentScope,
	onScopeDispose,
	useId,
	useSlots,
	provide,
	inject,
} from 'vue';
import type * as VueModule from 'vue';
import { useConfirm } from '~/composables/useConfirm';

// Node 25 and later define `localStorage` and `sessionStorage` on globalThis
// themselves, as getters that return undefined unless Node was started with
// `--localstorage-file`. Vitest's DOM environment leaves a global that Node
// already defines alone unless the name is on its own list, and these two are
// not, so the suites would read Node's undefined instead of a Storage. The
// config keeps Node's storage out of the workers, but a run that starts Node
// without that flag would still hit it, so whatever is not a happy-dom
// `Storage` here is replaced by a fresh one, as a fresh window would have. A
// spy on `Storage.prototype` reaches it either way.
if (typeof document !== 'undefined') {
	for (const name of ['localStorage', 'sessionStorage'] as const) {
		if (globalThis[name] instanceof Storage) continue;
		Object.defineProperty(globalThis, name, {
			value: new Storage(),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
}

// Every test file runs this setup in a worker of its own, and evaluating the
// auto-registered components (the UI kit and what it imports) takes several
// times as long as the rest of it. Most files never render one, so only a file
// that mounts something loads them: it names test-utils, a `.vue` file, the
// accessibility audit or a harness, or has a helper of its own beside it. A file
// this misses fails on the warn guard below ("Failed to resolve component"),
// not silently; name what it mounts through here.
const MOUNTS = /@vue\/test-utils|\.vue\b|__tests__\/(?:a11y|\w*Harness)\b|['"]\.\//;
const testPath = expect.getState().testPath;
if (!testPath || MOUNTS.test(readFileSync(testPath, 'utf8'))) {
	const { registerNuxtComponents } = await import('./nuxtComponents');
	registerNuxtComponents();
}
installVueWarnGuard();
// Every wrapper `mount` / `shallowMount` returns is unmounted after its test,
// also when an assertion or a wait in it failed, so no component, listener or
// teleported node outlives the test that made it. This is the suite's only
// registration: @vue/test-utils throws if a test file registers a second one.
// Registered after the warn guard so a warning raised while unmounting is still
// charged to the test that mounted (afterEach hooks run last-registered first).
enableAutoUnmountOnce(afterEach);
// A page starts the loads of its lazy components when it renders, stubbed or
// not, and warms other chunks behind them. A file that ends while one is still
// loading fails the run with an unhandled EnvironmentTeardownError although
// every test passed, so the environment stays up until the last one is in.
afterAll(() => vi.dynamicImportSettled());

// Make Vue reactivity primitives available globally (Nuxt auto-imports these)
vi.stubGlobal('ref', ref);
vi.stubGlobal('computed', computed);
vi.stubGlobal('reactive', reactive);
vi.stubGlobal('readonly', readonly);
vi.stubGlobal('watch', watch);
vi.stubGlobal('watchEffect', watchEffect);
vi.stubGlobal('onMounted', onMounted);
vi.stubGlobal('onUnmounted', onUnmounted);
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount);
vi.stubGlobal('nextTick', nextTick);
vi.stubGlobal('toRef', toRef);
vi.stubGlobal('toRefs', toRefs);
vi.stubGlobal('toValue', toValue);
vi.stubGlobal('toRaw', toRaw);
vi.stubGlobal('unref', unref);
vi.stubGlobal('isRef', isRef);
vi.stubGlobal('shallowRef', shallowRef);
vi.stubGlobal('triggerRef', triggerRef);
vi.stubGlobal('getCurrentInstance', getCurrentInstance);
vi.stubGlobal('getCurrentScope', getCurrentScope);
vi.stubGlobal('onScopeDispose', onScopeDispose);
// Nuxt auto-imports `useId` too; components that label a control by id need it.
vi.stubGlobal('useId', useId);
// UiPageHeader (registered for every suite) reads its slots through the auto-import.
vi.stubGlobal('useSlots', useSlots);
// The UI layer's dropdown menu hands its items their close through provide/inject.
vi.stubGlobal('provide', provide);
vi.stubGlobal('inject', inject);
// A plugin module can carry named exports next to its `defineNuxtPlugin` default
// (`plugins/plugin-composition.generated.ts` exports the bundled composition the
// admin rail and palette read), so importing it must not throw outside Nuxt.
vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
// The app's own composable, not a stand-in: with no dialog host mounted every
// question answers no, so a suite that never looks at a confirmation cannot
// run a destructive action by accident. `~/__tests__/confirm` adds a host the
// test answers for.
vi.stubGlobal('useConfirm', useConfirm);

// Type augmentation for global scope
declare global {
	const ref: typeof VueModule.ref;
	const computed: typeof VueModule.computed;
	const reactive: typeof VueModule.reactive;
	const readonly: typeof VueModule.readonly;
	const watch: typeof VueModule.watch;
	const watchEffect: typeof VueModule.watchEffect;
	const onMounted: typeof VueModule.onMounted;
	const onUnmounted: typeof VueModule.onUnmounted;
	const onBeforeUnmount: typeof VueModule.onBeforeUnmount;
	const nextTick: typeof VueModule.nextTick;
	const toRef: typeof VueModule.toRef;
	const toRefs: typeof VueModule.toRefs;
	const toValue: typeof VueModule.toValue;
	const toRaw: typeof VueModule.toRaw;
	const unref: typeof VueModule.unref;
	const isRef: typeof VueModule.isRef;
	const shallowRef: typeof VueModule.shallowRef;
	const triggerRef: typeof VueModule.triggerRef;
	const getCurrentInstance: typeof VueModule.getCurrentInstance;
	const getCurrentScope: typeof VueModule.getCurrentScope;
	const onScopeDispose: typeof VueModule.onScopeDispose;
	const useId: typeof VueModule.useId;
	type Ref<T> = VueModule.Ref<T>;
}
