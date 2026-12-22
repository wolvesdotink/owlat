import { createApi } from '@convex-dev/better-auth';
import schema from './schema';
import { createAuthOptions } from '../auth/auth';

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
} = createApi(schema, createAuthOptions);
