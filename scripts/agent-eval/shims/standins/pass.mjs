#!/usr/bin/env node
// Stands in for a check that takes gigabytes. It always passes; CI of the real repository runs the real one.
import { appendFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
appendFileSync('/eval/log/heavy.log', `${process.argv[1]} ${args.join(' ')}\n`);
if (args.join(' ').includes('--reporter json')) console.log('{"issues":[]}');
// The web typecheck moves this file when the run has passed.
const buildInfo = args.indexOf('--tsBuildInfoFile');
if (buildInfo >= 0) writeFileSync(args[buildInfo + 1], '{}');
