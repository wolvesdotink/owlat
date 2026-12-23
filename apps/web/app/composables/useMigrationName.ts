import { migrationNameKey } from '~/utils/systemMigrations';

/** A data migration's readable name, or its module name when it has none. */
export function useMigrationName(): (migration: string) => string {
	const { t, te } = useI18n();
	return (migration) => {
		const key = `components.system.migrationsCard.names.${migrationNameKey(migration)}`;
		return te(key) ? t(key) : migration;
	};
}
