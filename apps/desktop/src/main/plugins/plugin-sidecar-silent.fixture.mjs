#!/usr/bin/env node
import { writeFileSync } from 'node:fs';

// Test-only fixture that never completes the MCP handshake. It still records
// its pid so the spec can prove the handshake timeout reaped the process.
writeFileSync('sidecar.pid', String(process.pid));
process.stdin.resume();
