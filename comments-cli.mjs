#!/usr/bin/env node
// The command `comment-check`: runs comments.mjs on the folder it is started in.
import { main } from "./comments.mjs";

process.exitCode = main(process.argv.slice(2));
