#!/usr/bin/env node
// The command `patch-check`: runs check.mjs on the folder it is started in.
import { main } from "./check.mjs";

process.exitCode = main(process.argv.slice(2));
