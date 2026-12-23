/**
 * The content domains are admin-only WRITES over member-readable lists.
 *
 * Segments, topics and automations are all gated on `<scope>:manage` in Convex
 * (`requireOrgPermission`), but the list pages used to offer create/edit/delete
 * to everyone and let the backend refuse the click with a forbidden toast.
 * These cases mount the real pages against the REAL `usePermissions()` — the
 * only stub is the organization role it reads — so they fail if a page stops
 * asking `can()`, and they fail if the shared permission map ever hands an
 * editor one of these permissions.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref, useSlots, type Ref } from 'vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { NuxtLinkStub } from '~/__tests__/nuxtComponents';
import { queryResult, paginatedResult } from '~/__tests__/queryStubs';
import { usePermissions } from '~/composables/usePermissions';
import { useLoadAllPages } from '~/composables/useLoadAllPages';
import { api } from '@owlat/api';
import { getFunctionName, type FunctionReference } from 'convex/server';
import ListPageShell from '~/components/list/ListPageShell.vue';
import BlockCard from '~/components/send/BlockCard.vue';
import AudienceListTable from '~/components/audience/AudienceListTable.vue';
import AutomationsListTable from '~/components/automations/ListTable.vue';
import AutomationsRowActions from '~/components/automations/RowActions.vue';
import UiSwitch from '@owlat/ui/components/ui/Switch.vue';
import UiTooltip from '@owlat/ui/components/ui/Tooltip.vue';
import RowContextMenu from '~/components/RowContextMenu.vue';
import UiContextMenu from '@owlat/ui/components/ui/ContextMenu.vue';
import { PlayIcon, UserIcon } from '@coolicons/vue';

Object.assign(globalThis, { useI18n: i18nStubs.useI18n });

const role: Ref<string | null> = ref('owner');

const SEGMENTS = [
	{
		_id: 'sg_1',
		name: 'Engaged, last 90 days',
		description: 'Opened or clicked recently',
		cachedCount: 942,
		createdAt: Date.parse('2026-05-17T09:00:00Z'),
		filters: [],
	},
];

const TOPICS = [
	{
		_id: 'tp_1',
		name: 'Product updates',
		description: 'Release notes',
		contactCount: 1284,
		createdAt: Date.parse('2026-04-23T09:00:00Z'),
	},
];

const BLOCKS = [
	{
		_id: 'bl_1',
		name: 'Footer with address',
		description: 'Postal address and the unsubscribe line',
		usageCount: 12,
		updatedAt: Date.parse('2026-06-02T09:00:00Z'),
	},
];

const AUTOMATIONS = [
	{
		_id: 'au_1',
		name: 'Welcome sequence',
		description: 'Three emails over the first week',
		status: 'active',
		statsActive: 318,
		createdAt: Date.parse('2026-01-23T09:00:00Z'),
		triggerType: 'contact_created',
	},
];

function stubNuxt() {
	vi.stubGlobal('useHead', vi.fn());
	vi.stubGlobal('definePageMeta', vi.fn());
	vi.stubGlobal('useRoute', () => ({ query: {}, params: {} }));
	vi.stubGlobal('useRouter', () => ({ push: vi.fn(), replace: vi.fn() }));
	vi.stubGlobal('useToast', () => ({ showToast: vi.fn() }));
	vi.stubGlobal('useState', <T>(_key: string, init?: () => T) => ref(init?.()));
	vi.stubGlobal('useBackendOperation', () => ({ run: vi.fn(), isLoading: ref(false) }));
	vi.stubGlobal('useOrganizationQuery', () => queryResult(null));
	vi.stubGlobal('useConvexQuery', () => queryResult(null));
	vi.stubGlobal('useDataTableViewport', () => ref(true));
	vi.stubGlobal('useKeyboardShortcuts', () => ({
		registerNewShortcut: vi.fn(),
		registerEscapeHandler: vi.fn(),
		unregisterShortcut: vi.fn(),
		unregisterEscapeHandler: vi.fn(),
	}));
	vi.stubGlobal('useDataTable', () => ({
		searchQuery: ref(''),
		debouncedSearch: ref(''),
		sortBy: ref('createdAt'),
		sortOrder: ref('desc'),
		toggleSort: vi.fn(),
		getSortIcon: () => null,
		getAriaSort: () => undefined,
	}));
	vi.stubGlobal('useClickOutsideSelector', vi.fn());
	vi.stubGlobal('useDebouncedSearch', () => ({ searchQuery: ref(''), debouncedSearch: ref('') }));
	vi.stubGlobal('useTopicsList', () => paginatedResult([]));
	vi.stubGlobal('useLoadAllPages', useLoadAllPages);
	// The audience lists share their row markup through `AudienceListTable`,
	// mounted for real below, so the gate is asserted on the rendered buttons.
	vi.stubGlobal('useSlots', useSlots);
	// The role is the only thing these cases vary — `usePermissions` itself is
	// the production composable, reading the shared permission map.
	vi.stubGlobal('useOrganizationContext', () => ({
		role,
		hasActiveOrganization: ref(true),
		isLoading: ref(false),
	}));
	vi.stubGlobal('usePermissions', usePermissions);
}

const SLOTTED = { template: '<div><slot /></div>' };

const STUBS = {
	UiCard: SLOTTED,
	UiInput: true,
	UiModal: true,
	UiSelect: true,
	UiCheckbox: true,
	UiIconBox: true,
	UiSpinner: true,
	UiPageHeader: { template: '<div><slot /><slot name="actions" /></div>' },
	AudienceTabs: true,
	SendTabs: true,
	UiQueryBoundary: SLOTTED,
	UiEmptyState: { template: '<div><slot name="action" /></div>' },
	DashboardListSkeleton: true,
	UiUnsavedChangesDialog: true,
	UiTextarea: true,
	UiConfirmDialog: true,
	UiDropdownMenu: true,
	UiDropdownMenuItem: true,
	UiDropdownDivider: true,
	ConditionsConditionEditor: true,
	// The list frame and the audience rows render for real: the write actions
	// live inside them.
	ListPageShell,
	AudienceListTable,
	SendBlockCard: BlockCard,
	// A shallow stub would swallow the icon-only write controls it wraps.
	UiTooltip,
	// Row names are links; render them so the list's content can be asserted.
	NuxtLink: NuxtLinkStub,
	ListSortMenu: true,
	UiSegmentedControl: true,
	UiConfirmationDialog: true,
};

// `stubNuxt` runs at mount time, so a per-page stub set in a `beforeEach` would
// be clobbered by the defaults. Pass it here instead and it lands last.
async function mountPage(
	loader: () => Promise<{ default: unknown }>,
	overrides: Record<string, unknown> = {},
	extraStubs: Record<string, unknown> = {}
) {
	stubNuxt();
	for (const [name, value] of Object.entries(overrides)) vi.stubGlobal(name, value);
	const Page = (await loader()).default;
	return mount(Page as never, {
		shallow: true,
		global: {
			plugins: [createTestI18n()],
			stubs: { ...STUBS, ...extraStubs },
			// Auto-imported formatters the TEMPLATES call: outside the Nuxt vite
			// plugin they resolve through the instance proxy, not module scope.
			mocks: { formatDate: (value: number) => new Date(value).toISOString().slice(0, 10) },
		},
	});
}

beforeEach(() => {
	role.value = 'owner';
});

describe('segments list', () => {
	beforeEach(() => {
		vi.stubGlobal('useOrganizationPaginatedQuery', () => paginatedResult(SEGMENTS));
		vi.stubGlobal('useSegmentFilters', () => ({
			describeFilters: () => 'All contacts',
			conditions: ref([]),
		}));
		vi.stubGlobal('useSegmentForm', () => ({
			isSegmentModalOpen: ref(false),
			isEditMode: ref(false),
			segmentForm: { name: '', description: '', filters: { logic: 'AND', conditions: [] } },
			segmentErrors: { name: '', conditions: '', general: '' },
			isSaving: ref(false),
			isSegmentFormDirty: ref(false),
			matchingCount: ref(null),
			countLoading: ref(false),
			openCreateModal: vi.fn(),
			openEditModal: vi.fn(),
			closeSegmentModal: vi.fn(),
			handleSave: vi.fn(),
			isDeleteModalOpen: ref(false),
			deleteTarget: ref(null),
			isDeleting: ref(false),
			openDeleteModal: vi.fn(),
			closeDeleteModal: vi.fn(),
			handleDelete: vi.fn(),
		}));
		vi.stubGlobal('useFormModal', () => ({
			isOpen: ref(false),
			open: vi.fn(),
			close: vi.fn(),
			requestClose: vi.fn(),
			isConfirmOpen: ref(false),
			confirmDiscard: vi.fn(),
			cancelDiscard: vi.fn(),
		}));
	});

	it('offers create, edit and delete to an admin', async () => {
		role.value = 'admin';
		const wrapper = await mountPage(() => import('../audience/segments/index.vue'));

		expect(wrapper.find('button[aria-label="Edit segment"]').exists()).toBe(true);
		expect(wrapper.find('button[aria-label="Delete segment"]').exists()).toBe(true);
		expect(wrapper.text()).not.toContain('Only owners and admins');
		wrapper.unmount();
	});

	it('takes the write actions off an editor and says who may use them', async () => {
		role.value = 'editor';
		const wrapper = await mountPage(() => import('../audience/segments/index.vue'));

		expect(wrapper.find('button[aria-label="Edit segment"]').exists()).toBe(false);
		expect(wrapper.find('button[aria-label="Delete segment"]').exists()).toBe(false);
		expect(wrapper.text()).toContain('Only owners and admins can create or edit segments.');
		// The list itself is member-readable and stays, its name a link to the
		// segment.
		expect(wrapper.findAll('tbody tr')).toHaveLength(1);
		expect(wrapper.get('a[href="/dashboard/audience/segments/sg_1"]').text()).toContain(
			'Engaged, last 90 days'
		);
		wrapper.unmount();
	});

	it('shows no gate copy while the role is still unresolved', async () => {
		role.value = null;
		const wrapper = await mountPage(() => import('../audience/segments/index.vue'));

		expect(wrapper.text()).not.toContain('Only owners and admins');
		wrapper.unmount();
	});
});

describe('topics list', () => {
	beforeEach(() => {
		vi.stubGlobal('useOrganizationPaginatedQuery', () => paginatedResult(TOPICS));
		vi.stubGlobal('useTopicForm', () => ({
			isTopicModalOpen: ref(false),
			isEditMode: ref(false),
			topicForm: { id: '', name: '', description: '', requireDoubleOptIn: false },
			topicErrors: { name: '', general: '' },
			isSaving: ref(false),
			openCreateModal: vi.fn(),
			openEditModal: vi.fn(),
			closeTopicModal: vi.fn(),
			handleSave: vi.fn(),
			isDeleteModalOpen: ref(false),
			deleteTarget: ref(null),
			isDeleting: ref(false),
			openDeleteModal: vi.fn(),
			closeDeleteModal: vi.fn(),
			handleDelete: vi.fn(),
		}));
	});

	it('offers edit and delete to an admin', async () => {
		role.value = 'admin';
		const wrapper = await mountPage(() => import('../audience/topics/index.vue'));

		expect(wrapper.find('button[aria-label="Edit topic"]').exists()).toBe(true);
		expect(wrapper.find('button[aria-label="Delete topic"]').exists()).toBe(true);
		wrapper.unmount();
	});

	it('takes them off an editor', async () => {
		role.value = 'editor';
		const wrapper = await mountPage(() => import('../audience/topics/index.vue'));

		expect(wrapper.find('button[aria-label="Edit topic"]').exists()).toBe(false);
		expect(wrapper.find('button[aria-label="Delete topic"]').exists()).toBe(false);
		expect(wrapper.text()).toContain('Only owners and admins can create or edit topics.');
		expect(wrapper.text()).toContain('Product updates');
		wrapper.unmount();
	});
});

// Reusable blocks are `templates:manage`. This case exists because the grid
// card's hover overlay and the card's dropdown are two controls for the SAME
// `blocks.update` mutation, and the first shipped ungated while the second was
// gated — a disagreement only a case that looks at both would catch.
describe('blocks list', () => {
	// The list goes through the organization-gated query; the stats query next
	// to it resolves empty.
	const BLOCKS_LIST = getFunctionName(api.emailBlocks.blocks.listCards);
	const blocksQuery = {
		useOrganizationQuery: (query: FunctionReference<'query'>) =>
			queryResult(getFunctionName(query) === BLOCKS_LIST ? BLOCKS : null),
	};

	it('offers quick settings, duplicate and delete to an admin', async () => {
		role.value = 'admin';
		const wrapper = await mountPage(() => import('../send/blocks/index.vue'), blocksQuery);

		expect(wrapper.find('button[aria-label="Quick settings"]').exists()).toBe(true);
		expect(wrapper.find('button[aria-label="Edit content"]').exists()).toBe(true);
		wrapper.unmount();
	});

	it('takes every write off an editor and keeps the library browsable', async () => {
		role.value = 'editor';
		const wrapper = await mountPage(() => import('../send/blocks/index.vue'), blocksQuery);

		expect(wrapper.find('button[aria-label="Quick settings"]').exists()).toBe(false);
		expect(wrapper.text()).toContain('Only owners and admins can create or delete blocks.');
		// Opening a block to read it is not a write, so it stays.
		expect(wrapper.find('button[aria-label="Edit content"]').exists()).toBe(true);
		expect(wrapper.text()).toContain('Footer with address');
		wrapper.unmount();
	});
});

describe('automations list', () => {
	// The rows and their actions render for real, menu items included, so the
	// gate is asserted on what an editor can actually reach.
	const automationStubs = {
		AutomationsListTable,
		AutomationsRowActions,
		UiSwitch,
		// Each row renders inside its context menu's slot.
		RowContextMenu,
		UiContextMenu,
		UiDropdownMenu: { template: '<div><slot name="trigger" /><slot /></div>' },
		UiDropdownMenuItem: { template: '<button role="menuitem"><slot /></button>' },
	};
	const listQuery = {
		useOrganizationPaginatedQuery: () => paginatedResult(AUTOMATIONS),
		// Going back to the ungated query would reach this and fail the mount.
		usePaginatedQuery: () => {
			throw new Error('the automations list must read through useOrganizationPaginatedQuery');
		},
	};

	beforeEach(() => {
		vi.stubGlobal('useAutomation', () => ({}));
		vi.stubGlobal('useAutomationBadges', () => ({
			getStatusBadge: () => ({ color: '', icon: PlayIcon, label: 'common.active' }),
			getTriggerDisplay: () => ({
				color: '',
				bgColor: '',
				icon: UserIcon,
				label: 'common.name',
			}),
		}));
	});

	it('offers edit, the active switch and the action menu to an admin', async () => {
		role.value = 'admin';
		const wrapper = await mountPage(
			() => import('../automations/index.vue'),
			listQuery,
			automationStubs
		);

		expect(wrapper.find('button[aria-label="Edit"]').exists()).toBe(true);
		expect(wrapper.find('[role="switch"]').exists()).toBe(true);
		expect(wrapper.find('button[aria-label="More actions"]').exists()).toBe(true);
		// The name, the pencil and the switch are not repeated in the menu.
		const menu = wrapper.findAll('[role="menuitem"]').map((item) => item.text());
		expect(menu).toEqual(['Duplicate']);
		wrapper.unmount();
	});

	it('takes the write actions off an editor', async () => {
		role.value = 'editor';
		const wrapper = await mountPage(
			() => import('../automations/index.vue'),
			listQuery,
			automationStubs
		);

		expect(wrapper.find('button[aria-label="Edit"]').exists()).toBe(false);
		expect(wrapper.find('[role="switch"]').exists()).toBe(false);
		// The name already opens the detail page, so no menu is left to offer.
		expect(wrapper.find('button[aria-label="More actions"]').exists()).toBe(false);
		expect(wrapper.findAll('[role="menuitem"]')).toHaveLength(0);
		expect(wrapper.text()).toContain('Only owners and admins can create or edit automations.');
		expect(wrapper.text()).toContain('Welcome sequence');
		wrapper.unmount();
	});
});
