/**
 * Can this server send mail itself?
 *
 * The interactive wizard asks right before the sending-provider question. A
 * failed or impossible check changes the advice and the preselected row, never
 * what the operator may choose. An install without prompts already carries the
 * choice, so it is told what stands in the way before the stack is started; the
 * desktop app shows that in its timeline. The web wizard asks the same question through
 * `apps/web/server/api/setup/sending-check.post.ts`.
 */

import { log } from '@clack/prompts';
import pc from 'picocolors';
import { runSendingPreflight, type SendingPreflight } from '@owlat/shared/sendingPreflight';
import { isOwnSendProviderKind } from '@owlat/shared/sendProviderCatalog';
import type { EnvMap } from '../lib/env';
import { progressSpinner, SetupStep, type Reporter } from '../lib/progress';

const SENDING_FROM_A_VPS_GUIDE = 'https://docs.owlat.app/guide/sending-from-a-vps';

const COULD_NOT_CHECK = 'could not check';

function port25Line(status: SendingPreflight['port25']): string {
	if (status === 'open') return 'open';
	return status === 'blocked' ? 'blocked' : `${COULD_NOT_CHECK} (this does not mean it is blocked)`;
}

function reverseDnsLine({ address, reverseDns, ptrNames }: SendingPreflight): string {
	const names = ptrNames.join(', ');
	if (reverseDns === 'unknown') return COULD_NOT_CHECK;
	if (reverseDns === 'ok') return `${address} is ${names}, and the name points back`;
	return names ? `${address} is ${names}, but the name does not point back` : 'not set up';
}

function blocklistLine({ blocklists }: SendingPreflight): string {
	const named = (status: 'clean' | 'listed' | 'unknown') =>
		blocklists.filter((list) => list.status === status).map((list) => list.name);
	const parts = [
		...(named('listed').length > 0 ? [`listed by ${named('listed').join(', ')}`] : []),
		...(named('clean').length > 0 ? [`not listed by ${named('clean').join(', ')}`] : []),
		...(named('unknown').length > 0 ? [`${COULD_NOT_CHECK} ${named('unknown').join(', ')}`] : []),
	];
	return parts.length > 0 ? parts.join('; ') : COULD_NOT_CHECK;
}

function adviceLines(result: SendingPreflight): string[] {
	if (result.recommendation === 'relay') {
		return [
			'Recommended: send through a relay (any of the services below except your own MTA).',
			'To send directly from this server instead, change this first:',
			...result.problems.flatMap((problem) => [
				`  • ${problem.message}`,
				`    ${problem.nextAction}`,
			]),
			'You can still choose your own MTA now and fix this later.',
			`Guide: ${SENDING_FROM_A_VPS_GUIDE}`,
		];
	}
	if (result.recommendation === 'direct') {
		return [
			'This server can send mail itself, so your own MTA and a relay are both good choices.',
			'With your own MTA, the reverse DNS name and the mail hostname (EHLO) must be the same.',
		];
	}
	return [
		'Nothing found that stops this server from sending, but not every check gave an answer.',
		'A relay is the safe choice. With your own MTA, run `owlat doctor` after the install to check again.',
	];
}

/** The result in plain words. Pure, so the wording is testable. */
export function sendingCheckLines(result: SendingPreflight): string[] {
	return [
		`Outgoing port 25: ${port25Line(result.port25)}`,
		`Reverse DNS (PTR): ${reverseDnsLine(result)}`,
		`Blocklists: ${blocklistLine(result)}`,
		...(result.address
			? []
			: ['The public address of this server could not be read, so nothing was looked up for it.']),
		'',
		...adviceLines(result),
	];
}

function configuredSendingIps(env: EnvMap): string[] {
	return `${env['IP_POOLS_TRANSACTIONAL'] ?? ''},${env['IP_POOLS_CAMPAIGN'] ?? ''}`.split(',');
}

/** Run the check, show the result, and return it for the picker. */
export async function checkSendingBeforeChoice(
	existingEnv: EnvMap,
	run: (configuredIps: readonly string[]) => Promise<SendingPreflight> = runSendingPreflight
): Promise<SendingPreflight['recommendation']> {
	log.info(
		'Checking whether this server can send mail itself. It connects to Gmail, Outlook and Yahoo on port 25 without sending mail, and looks its public address up in DNS and on public blocklists.'
	);
	const spinner = progressSpinner();
	spinner.start('Checking port 25, reverse DNS and blocklists (up to 12 seconds)');
	const result = await run(configuredSendingIps(existingEnv));
	spinner.stop(
		result.recommendation === 'relay'
			? pc.yellow('Sending directly from this server would not work well yet')
			: result.recommendation === 'direct'
				? pc.green('This server can send mail itself')
				: pc.dim('Not everything could be checked')
	);
	const show = result.recommendation === 'relay' ? log.warn : log.message;
	show(sendingCheckLines(result).join('\n'));
	return result.recommendation;
}

/**
 * The same check for an install without prompts that chose the own mail server.
 * It never stops the install: port 25 and blocklists are fixed with the
 * provider, and the MTA's identity gate decides about reverse DNS.
 */
export async function reportSendingCheck(
	env: EnvMap,
	reporter: Reporter,
	run: (configuredIps: readonly string[]) => Promise<SendingPreflight> = runSendingPreflight
): Promise<void> {
	if (!isOwnSendProviderKind(env['EMAIL_PROVIDER'])) return;
	reporter.step(SetupStep.Preflight, 'Checking whether this server can send mail');
	const { problems, recommendation } = await run(configuredSendingIps(env));
	for (const problem of problems) {
		const line = `${problem.message} ${problem.nextAction}`;
		log.warn(line);
		reporter.log(line, 'stderr');
	}
	if (problems.length > 0) {
		const line = `To send through a relay instead, see ${SENDING_FROM_A_VPS_GUIDE}`;
		log.message(line);
		reporter.log(line, 'stderr');
		reporter.warn(problems.map((problem) => problem.message).join(' '));
	} else {
		reporter.ok(recommendation === 'direct' ? 'This server can send mail itself' : undefined);
	}
}
