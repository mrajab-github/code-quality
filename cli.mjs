#!/usr/bin/env node
import { main } from "./check.mjs";

process.exitCode = main(process.argv.slice(2));
