import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { getFunctionName } from 'convex/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionCtx } from '../../_generated/server';
import { createAuthOptions } from '../auth';

afterEach(() => vi.unstubAllEnvs());

describe('invitation identity verification with installed BetterAuth', () => {
	it.each(['', 'false'])(
		'blocks member-to-admin invitation theft when legacy verification is %j',
		async (setting) => {
			vi.stubEnv('REQUIRE_EMAIL_VERIFICATION', setting);
			vi.stubEnv('OWLAT_DEV_MODE', 'false');
			vi.stubEnv('SITE_URL', 'https://owlat.example');
			vi.stubEnv('DEFAULT_FROM_DOMAIN', 'owlat.example');
			vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-123456789012345678901234567890');
			const now = new Date();
			const db: Record<string, Array<Record<string, unknown>>> = {
				user: [
					{
						id: 'seeded-owner',
						email: 'owner@owlat.example',
						name: 'Owner',
						emailVerified: true,
						createdAt: now,
						updatedAt: now,
					},
				],
				account: [],
				session: [],
				organization: [{ id: 'audit-org', name: 'Audit', slug: 'audit', createdAt: now }],
				member: [],
				invitation: [],
				verification: [],
			};
			const ctx = {
				runQuery: vi.fn(async (_ref, args) => {
					// Nobody saved a language.
					if (args.authUserIds) return [];
					const rows = db[args.model] ?? [];
					return {
						page: rows.filter((row) =>
							args.where.every(
								(condition: { field: string; value: unknown }) =>
									row[condition.field] === condition.value
							)
						),
					};
				}),
				runAction: vi.fn(async () => ({ success: true })),
				runMutation: vi.fn(async () => null),
			} as unknown as ActionCtx;
			const production = createAuthOptions(ctx);
			// Exercise the actual registration hook and organization plugin. The
			// in-memory adapter replaces only persistence; no external I/O is used.
			const auth = betterAuth({
				...production,
				database: memoryAdapter(db),
				plugins: production.plugins.filter((plugin) => plugin.id === 'organization'),
			});
			function invite(id: string, email: string, role: string) {
				db['invitation']!.push({
					id,
					email,
					role,
					organizationId: 'audit-org',
					status: 'pending',
					inviterId: 'seeded-owner',
					createdAt: now,
					expiresAt: new Date(Date.now() + 60_000),
				});
			}
			async function signup(email: string) {
				const result = await auth.api.signUpEmail({
					body: { email, password: 'test-password-1234', name: 'Audit' },
					returnHeaders: true,
				});
				const cookie = result.headers
					.getSetCookie()
					.map((value) => value.split(';')[0])
					.join('; ');
				return { id: result.response.user.id, headers: new Headers({ cookie }) };
			}
			invite('editor-invite', 'editor@owlat.example', 'editor');
			const editor = await signup('editor@owlat.example');
			// Existing unverified members retain access under the legacy policy.
			// Seed membership as the trusted bootstrap/previous acceptance would.
			db['member']!.push({
				id: 'editor-membership',
				userId: editor.id,
				organizationId: 'audit-org',
				role: 'editor',
				createdAt: now,
			});
			invite('admin-invite', 'invitee@owlat.example', 'admin');
			// Editors cannot list invitations, but an invitation id can still leak
			// (a forwarded email), so acceptance must hold on its own.
			await expect(
				auth.api.listInvitations({
					headers: editor.headers,
					query: { organizationId: 'audit-org' },
				})
			).rejects.toMatchObject({ status: 'FORBIDDEN' });
			const target = { id: 'admin-invite', email: 'invitee@owlat.example' };
			const impostor = await signup(target.email);
			// A new account is asked to confirm its address, not told it is
			// changing a login email it never had.
			expect(ctx.runAction).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					to: target.email,
					subject: 'Confirm your email address — Owlat',
				})
			);
			await expect(
				auth.api.acceptInvitation({ headers: impostor.headers, body: { invitationId: target.id } })
			).rejects.toMatchObject({ status: 'FORBIDDEN' });
			expect(db['member']!.some((member) => member['userId'] === impostor.id)).toBe(false);
			// Proving ownership unlocks only the invitation's intended membership.
			db['user']!.find((user) => user['id'] === impostor.id)!['emailVerified'] = true;
			const verifiedSignIn = await auth.api.signInEmail({
				body: { email: target.email, password: 'test-password-1234' },
				returnHeaders: true,
			});
			const verifiedCookie = verifiedSignIn.headers
				.getSetCookie()
				.map((value) => value.split(';')[0])
				.join('; ');
			const accepted = await auth.api.acceptInvitation({
				headers: new Headers({ cookie: verifiedCookie }),
				body: { invitationId: target.id },
			});
			expect(accepted.member.role).toBe('admin');
		}
	);
});

describe('accepting an invitation', () => {
	it('creates the new member’s profile when sign-up had to wait for a confirmed address', async () => {
		// With verification required, sign-up returns no session, so the sign-up
		// page cannot write the profile; the membership has to.
		vi.stubEnv('REQUIRE_EMAIL_VERIFICATION', 'true');
		vi.stubEnv('OWLAT_DEV_MODE', 'false');
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		vi.stubEnv('DEFAULT_FROM_DOMAIN', 'owlat.example');
		vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-123456789012345678901234567890');
		const now = new Date();
		const db: Record<string, Array<Record<string, unknown>>> = {
			user: [
				{
					id: 'seeded-owner',
					email: 'owner@owlat.example',
					name: 'Owner',
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				},
			],
			account: [],
			session: [],
			organization: [{ id: 'team-org', name: 'Team', slug: 'team', createdAt: now }],
			member: [
				{
					id: 'owner-membership',
					userId: 'seeded-owner',
					organizationId: 'team-org',
					role: 'owner',
					createdAt: now,
				},
			],
			invitation: [
				{
					id: 'teammate-invite',
					email: 'teammate@owlat.example',
					role: 'editor',
					organizationId: 'team-org',
					status: 'pending',
					inviterId: 'seeded-owner',
					createdAt: now,
					expiresAt: new Date(Date.now() + 60_000),
				},
			],
			verification: [],
		};
		const profileWrites: Array<{ fn: string; args: unknown }> = [];
		const ctx = {
			runQuery: vi.fn(async (_ref, args) => {
				const rows = db[args.model] ?? [];
				return {
					page: rows.filter((row) =>
						args.where.every(
							(condition: { field: string; value: unknown }) =>
								row[condition.field] === condition.value
						)
					),
				};
			}),
			runAction: vi.fn(async () => ({ success: true })),
			runMutation: vi.fn(async (ref, args) => {
				const fn = getFunctionName(ref);
				// The recipient limit of the sign-up's confirmation mail: not held back.
				if (fn === 'auth/authMailLimit:isHeldBack') return false;
				// The password limit of the sign-in: a slot is free.
				if (fn.startsWith('auth/attemptCounts:')) return null;
				profileWrites.push({ fn, args });
				return null;
			}),
		} as unknown as ActionCtx;
		const production = createAuthOptions(ctx);
		const auth = betterAuth({
			...production,
			database: memoryAdapter(db),
			plugins: production.plugins.filter((plugin) => plugin.id === 'organization'),
		});

		const signUp = await auth.api.signUpEmail({
			body: { email: 'teammate@owlat.example', password: 'test-password-1234', name: 'Tea Mate' },
		});
		expect(signUp.token).toBeNull();
		const teammateId = signUp.user.id;
		db['user']!.find((user) => user['id'] === teammateId)!['emailVerified'] = true;
		const signIn = await auth.api.signInEmail({
			body: { email: 'teammate@owlat.example', password: 'test-password-1234' },
			returnHeaders: true,
		});
		const cookie = signIn.headers
			.getSetCookie()
			.map((value) => value.split(';')[0])
			.join('; ');
		expect(profileWrites).toEqual([]);

		await auth.api.acceptInvitation({
			headers: new Headers({ cookie }),
			body: { invitationId: 'teammate-invite' },
		});

		expect(profileWrites).toEqual([
			{
				fn: 'auth/userProfiles:createInternal',
				args: { authUserId: teammateId, email: 'teammate@owlat.example', name: 'Tea Mate' },
			},
		]);
	});
});
