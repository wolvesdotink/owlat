import { createApi } from '@convex-dev/better-auth';
import schema, { uniquenessOptions } from './schema';

// Every authenticated query and mutation calls into this module at least once,
// and Convex evaluates its whole import graph inside that call's one second of
// user time. So it must not import `auth/auth.ts`: that loads all of Better
// Auth and the auth emails, and on a slow server the call times out.
// `scripts/check-schema-imports.ts` holds the graph to this folder.
//
// Export adapter functions using the local schema with organization support.
// Better Auth calls `consumeOne` (one-time tokens) and `incrementOne`
// (two-factor lockout, backup codes) through this component, so both must stay
// exported or those calls fail at runtime.
export const {
	create,
	findOne,
	findMany,
	updateOne,
	consumeOne,
	incrementOne,
	updateMany,
	deleteOne,
	deleteMany,
} = createApi(schema, () => uniquenessOptions);
