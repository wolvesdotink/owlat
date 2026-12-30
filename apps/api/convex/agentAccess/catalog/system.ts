import type { AreaCatalog } from './types';

export const SYSTEM_CATALOG: AreaCatalog = {
	'migrations/admin:list': { summary: 'List the data migrations and their progress.' },
	'migrations/admin:runPending': { summary: 'Run the pending data migrations.' },
	'migrations/admin:updateBlockers': {
		summary: 'List the migrations that must finish before an update.',
	},
	'maintenance/releaseCheck:checkForUpdates': {
		summary: 'Check whether a newer version of Owlat exists.',
		isReadOnly: true,
	},
	'maintenance/updates:getLatestRelease': {
		summary: 'Read the installed and the latest known version.',
	},
	'maintenance/updates:listUpdateHistory': { summary: 'List the past updates of this server.' },
	'maintenance/updates:getUnfinishedUpdate': {
		summary: 'Read whether an update is still running.',
	},
	'maintenance/workerRegistry:getForAdmin': {
		summary: 'Read which background services are running.',
	},
	'maintenance/backups:getBackupState': { summary: 'Read the backup plan and the last backup.' },
	'maintenance/backups:setScheduleEnabled': {
		summary: 'Record whether the daily backup is installed.',
	},
	'maintenance/backups:logManualRun': { summary: 'Record the result of a manual backup.' },
	'desktop/updates:getPolicy': { summary: 'Read which version the desktop app updates to.' },
	'desktop/updates:listReleases': { summary: 'List the versions of the desktop app.' },
	'desktop/updates:updatePolicy': { summary: 'Set which version the desktop app updates to.' },
	'desktop/updates:checkNow': { summary: 'Look for a new version of the desktop app.' },
	'platformAdmin/queries:getPlatformStats': { summary: 'Read the numbers of this server.' },
	'platformAdmin/queries:getOrganizationDetail': {
		summary: 'Read the details of the workspace for an operator.',
	},
	'platformAdmin/queries:getContentReviewQueue': {
		summary: 'List the content that waits for review.',
	},
	'platformAdmin/queries:listRecentAbuse': { summary: 'List the recent abuse events.' },
};
