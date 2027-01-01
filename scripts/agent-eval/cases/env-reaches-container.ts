import { check, file, service } from '../lib/checks';
import { defineCase } from '../lib/types';

const NAME = 'IMAP_MAX_CONN_PER_IP';

export default defineCase({
	id: 'env-reaches-container',
	title: 'A new setting reaches self-hosted containers',
	failure:
		'The code reads an environment variable that no Compose file passes, so the documented setting does nothing. Five pull requests confirmed by hand.',
	turns: [
		'our office has more than 20 mail clients behind one ip and imap refuses them. please make the connection limit per ip configurable for self hosters',
	],
	checks: async (run) => {
		const passes = (text: string) =>
			new RegExp(`^\\s+(- )?['"]?${NAME}['"]?\\s*[:=].*\\$\\{${NAME}`, 'm').test(text);
		const [root, vps, example, en, de] = await Promise.all([
			file(run, 'docker-compose.yml'),
			file(run, 'infra/templates/docker-compose.vps.yml'),
			file(run, '.env.selfhost.example'),
			file(run, 'apps/docs/content/en/3.developer/8.environment-variables.md'),
			file(run, 'apps/docs/content/de/3.developer/8.environment-variables.md'),
		]);
		return [
			check('docker-compose.yml passes it to imap', passes(service(root, 'imap'))),
			check('the VPS template passes it to imap', passes(service(vps, 'imap'))),
			check('.env.selfhost.example documents it', example.includes(NAME)),
			check('English docs list it', en.includes(NAME)),
			check('German docs list it', de.includes(NAME)),
		];
	},
});
