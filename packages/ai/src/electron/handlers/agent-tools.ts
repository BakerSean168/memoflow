import { ipcMain } from 'electron';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { AgentToolsCommandSchema } from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { withAuthenticatedValue, type AIElectronHandlerDeps } from './context';
import type { AgentToolsService } from '../../server/t3-engine/mcp/agent-tools-service';

export function registerAgentToolsHandlers(
  ctx: IElectronModuleContext,
  deps: AIElectronHandlerDeps,
  toolsService?: AgentToolsService,
): void {
  ipcMain.removeHandler(AIChannels.AGENT_TOOLS);
  ipcMain.handle(AIChannels.AGENT_TOOLS, async (_, command) =>
    withAuthenticatedValue<unknown>(ctx, async () => {
      if (!toolsService) {
        return fail({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Agent Tools require Desktop',
        });
      }
      const parsed = AgentToolsCommandSchema.safeParse(command);
      if (!parsed.success) {
        return fail({
          code: 'VALIDATION_ERROR',
          message: 'Invalid agent tools command',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })),
        });
      }
      const input = parsed.data;
      switch (input.action) {
        case 'get_settings':
          return ok(await toolsService.getSettings());
        case 'update_settings':
          return ok(await toolsService.updateSettings(input.patch));
        case 'list_agent_mcp_servers':
          return ok(await toolsService.listAgentMcpServers());
        case 'list_tools':
          return ok(await toolsService.listTools());
        case 'gateway_servers':
          return ok(await toolsService.gatewayServers());
        case 'gateway_sign_in_start':
          return ok(await toolsService.gatewaySignInStart(input.server));
        case 'gateway_sign_in_complete':
          await toolsService.gatewaySignInComplete(input.server, input.callbackUrl);
          return ok(null);
        case 'gateway_sign_out':
          await toolsService.gatewaySignOut(input.server);
          return ok(null);
        case 'server_icons':
          return ok(await toolsService.serverIcons());
      }
    }),
  );
  deps.installed.push(AIChannels.AGENT_TOOLS);
}
