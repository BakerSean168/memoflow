/**
 * Protocol constants derived from pingdotgg/t3code at baseline
 * 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5:
 * packages/effect-acp/src/protocol.ts and _generated/schema-v1.gen.ts.
 *
 * The generated Effect Schema validators are not copied; MemoFlow delegates
 * ACP wire validation to @agentclientprotocol/sdk 1.9.0 (stable v1) and keeps
 * the upstream method surface here for the unified provider-acp runtime.
 */
export const ACP_PROTOCOL_VERSION_V1 = 1 as const;
export const ACP_PROTOCOL_VERSION_V2 = 2 as const;

export const ACP_AGENT_METHODS = {
  initialize: 'initialize',
  authenticate: 'authenticate',
  sessionNew: 'session/new',
  sessionResume: 'session/resume',
  sessionClose: 'session/close',
  sessionSetMode: 'session/set_mode',
  sessionSetConfigOption: 'session/set_config_option',
  sessionPrompt: 'session/prompt',
} as const;

export const ACP_CLIENT_METHODS = {
  sessionUpdate: 'session/update',
  sessionCancel: 'session/cancel',
  sessionRequestPermission: 'session/request_permission',
  elicitationCreate: 'elicitation/create',
  fsReadTextFile: 'fs/read_text_file',
  fsWriteTextFile: 'fs/write_text_file',
} as const;
