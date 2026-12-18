/**
 * Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
 * Port of T3 `packages/provider-pi/src/server/mcpExtensionSource.ts`.
 *
 * A single temporary extension is written into the run directory. It registers
 * exactly one MCP endpoint (the existing LocalToolBridge) for the session and
 * unregisters it on shutdown. It never edits the user's global Pi profile or
 * extension directory, and it removes the temporary directory on close.
 *
 * Requires Pi >= 0.99 (`registerMcpServer`), verified against
 * `@earendil-works/pi-coding-agent` 1.0.3.
 */
export const PI_MCP_EXTENSION_FILENAME = 'memoflow.mjs';

export const PI_MCP_EXTENSION_SOURCE = `export default function (pi) {
  if (typeof pi.registerMcpServer !== 'function') throw new Error('MemoFlow requires Pi with session MCP support');
  const name = process.env.MEMOFLOW_PI_MCP_NAME;
  if (name) pi.registerMcpServer(name, {url: process.env.MEMOFLOW_PI_MCP_URL, headers: {Authorization: 'Bearer ' + process.env.MEMOFLOW_PI_MCP_TOKEN}, exposure: 'direct', timeout: 30});
  pi.on('tool_call', async (event, ctx) => {
    if (name && event.toolName.startsWith('mcp__' + name + '__')) return;
    const mode = process.env.MEMOFLOW_RUNTIME_MODE;
    if (mode === 'full-access' || (mode === 'auto-accept-edits' && ['edit', 'write'].includes(event.toolName))) return;
    const approved = await ctx.ui.confirm('Allow native Agent operation once?', event.toolName + ': ' + JSON.stringify(event.input).slice(0, 400));
    if (!approved) return {block: true, reason: 'User declined native operation'};
  });
  pi.on('session_shutdown', () => { if (name) pi.unregisterMcpServer(name); });
}`;
