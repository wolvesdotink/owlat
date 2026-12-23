/**
 * Opening a mailbox unfolds its folders in the app sidebar, in place. The
 * Postbox's own rail shows only where the sidebar has no room for folders, so
 * there is always exactly one of them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import ConversationsNav from '../ConversationsNav.vue';
import InboxChip from '../../inbox/InboxChip.vue';
import PostboxFolderDrawer from '../../postbox/PostboxFolderDrawer.vue';

vi.mock('~/composables/postbox/usePostboxMessageDrag', () => ({
	usePostboxMailboxDropTargets: () => ({ isOver: () => false, mailbox: () => ({}) }),
}));

const inbox = (mailboxId: string) => ({ mailboxId, name: mailboxId, address: '', unread: 0 });
const sidebarCollapsed = ref(false);
const collapsedGroups = ref<string[]>([]);
const activeMailboxId = ref<string | null>(null);
let route: { path: string; query: Record<string, unknown> };

beforeEach(() => {
	sidebarCollapsed.value = false;
	collapsedGroups.value = [];
	activeMailboxId.value = null;
	route = { path: '/dashboard/postbox/inbox', query: {} };
	Object.assign(globalThis, {
		useI18n: i18nStubs.useI18n,
		useMediaQuery: () => ref(true),
		useRoute: () => route,
		useFeatureFlag: () => ({ isEnabled: () => false }),
		usePermissions: () => ({ isAdmin: ref(false), isRoleLoading: ref(false) }),
		useInboxes: () => ({ inboxes: ref([inbox('one'), inbox('two')]), hasPersonalMail: ref(true) }),
		usePostboxActiveMailbox: () => ({ activeMailboxId }),
		useAnswerQueueCount: () => ({ count: ref(0) }),
		useSidebarState: () => ({ effectiveCollapsed: sidebarCollapsed }),
		useShellSidebarPrefs: () => ({
			perInbox: ref(3),
			sort: ref('recent'),
			isCollapsed: (key: string) => collapsedGroups.value.includes(key),
			toggleGroup: () => undefined,
		}),
	});
});

const InboxGroupStub = {
	props: ['inbox', 'isOpen', 'collapsed'],
	template: '<div class="group" :data-open="isOpen" :data-collapsed="collapsed" />',
};

function groups() {
	const wrapper = mount(ConversationsNav, {
		props: { collapsed: false, extraItems: [] },
		global: {
			plugins: [createTestI18n()],
			components: { InboxChip },
			stubs: {
				NuxtLink: true,
				UiTooltip: true,
				ShellInboxGroup: InboxGroupStub,
				ShellUnifiedFolders: { template: '<div class="unified" />' },
				ShellSidebarOptions: true,
				ShellTeamInboxGroup: true,
				ShellChatGroup: true,
				UiSkeleton: true,
			},
		},
	});
	return {
		unified: wrapper.find('.unified').exists(),
		open: wrapper.findAll('.group').map((group) => group.attributes('data-open')),
		collapsed: wrapper.findAll('.group').map((group) => group.attributes('data-collapsed')),
	};
}

describe('folders in the app sidebar', () => {
	it('opens the mailbox on screen and leaves the others alone', () => {
		route.query = { mailbox: 'two' };
		expect(groups()).toMatchObject({ open: ['false', 'true'], unified: false });
	});

	it('opens the first mailbox when nothing has been picked yet', () => {
		expect(groups().open).toEqual(['true', 'false']);
	});

	it('shows folders for a group that is folded for its conversations', () => {
		collapsedGroups.value = ['inbox:one', 'inbox:two'];
		expect(groups().collapsed).toEqual(['false', 'true']);
	});

	it('opens no mailbox outside mail', () => {
		route.path = '/dashboard';
		expect(groups().open).toEqual(['false', 'false']);
	});

	it('shows the unified folders under All inboxes', () => {
		route.path = '/dashboard/postbox/all-sent';
		expect(groups()).toMatchObject({ open: ['false', 'false'], unified: true });
	});
});

describe('the Postbox folder rail', () => {
	const rail = () =>
		mount(PostboxFolderDrawer, {
			props: { mailboxId: 'one' as never, folderRole: 'inbox', open: false },
			global: {
				plugins: [createTestI18n()],
				stubs: {
					DashboardNavigationPortal: { template: '<div><slot /></div>' },
					PostboxFolderRail: { template: '<div class="rail" />' },
				},
			},
		})
			.find('.rail')
			.exists();

	it('steps aside while the sidebar shows the folders', () => {
		expect(rail()).toBe(false);
	});

	it('shows beside the list when the sidebar is an icon strip', () => {
		sidebarCollapsed.value = true;
		expect(rail()).toBe(true);
	});
});
