import { createServer } from 'node:http';
import { installCrashHandlers, installShutdown } from '@owlat/shared/nodeShutdown';
import { startNodeMetrics } from '@owlat/shared/nodeMetrics';
import { renewHostScripts } from './hostScripts.js';
import { buildRequestListener } from './server.js';
import { readListenPort } from './config.js';
import {
	beginShutdown,
	exitAfterStoppingChildren,
	setShutdownHandle,
	SHUTDOWN_DEADLINE_MS,
} from './lifecycle.js';
import { reconcileInterruptedUpdate } from './update.js';
import { syncVersionRecord } from './versionRecord.js';

const log = (message: string, detail?: unknown) => {
	if (detail === undefined) console.info(`[updater] ${message}`);
	else console.error(`[updater] ${message}`, detail);
};

installCrashHandlers({ log });

// Read before anything else runs, so a bad PORT ends the boot with its name.
const port = readListenPort();

// The updater logs plain lines, so the stall record goes out as JSON text.
const metrics = startNodeMetrics({
	log: { warn: (record, message) => console.warn(`[updater] ${message}`, JSON.stringify(record)) },
});

// A rollout the previous process never finished is settled before anything
// else is served: its record says so in words, and a template it had only
// staged is removed.
await reconcileInterruptedUpdate();

// VERSION names what `.env` pins, whatever the last rollout's verdict. Logged,
// never fatal.
const versionRecord = await syncVersionRecord();
if (versionRecord?.ok) log(versionRecord.stdout);
else if (versionRecord) log('could not write VERSION:', versionRecord.stderr);

// Before the listener, so no rollout or rollback can run beside it.
const scripts = await renewHostScripts();
if (scripts.renewed.length > 0)
	log(`renewed on the host: scripts/${scripts.renewed.join(', scripts/')}`);
for (const warning of scripts.warnings) console.warn(`[updater] warning: ${warning}`);

const server = createServer(buildRequestListener({ metrics: metrics.registry }));

// The budget is in lifecycle.ts: a rollout that can still back out stops as
// soon as the signal lands (`beginShutdown`), one that has promoted its
// release gets the deadline to finish recreating, and a Docker command still
// running when it expires is stopped and collected before the process exits,
// all inside the updater's compose stop_grace_period.
setShutdownHandle(
	installShutdown({
		server,
		timeoutMs: SHUTDOWN_DEADLINE_MS,
		log,
		onShutdown: () => {
			beginShutdown();
			metrics.stop();
		},
		exit: (code) => void exitAfterStoppingChildren(code),
	})
);

server.listen(port, '0.0.0.0', () => {
	console.info(`Updater sidecar listening on port ${port}`);
});
