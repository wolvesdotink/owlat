/**
 * GroupMQ's `getJob` rejects rather than resolving null when the job hash is
 * gone. Match its message exactly: anything else (a dropped Redis connection,
 * a NOSCRIPT) says nothing about the job and must not be read as "no such job".
 */
export function isJobNotFound(err: unknown, jobId: string): boolean {
	return err instanceof Error && err.message === `Job ${jobId} not found`;
}
