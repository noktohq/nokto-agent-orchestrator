#!/usr/bin/env node
import { runCli } from './cliProgram.js';

process.exitCode = await runCli(process.argv);
