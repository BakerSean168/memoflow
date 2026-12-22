/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/web/src/components/settings/mcpServerForm.logic.ts
 *
 * Current status: orphaned. No host imports this module after the Tools settings
 * partition was retired; it is retained alongside its orphaned Vue callers only
 * until a later cleanup slice removes them and does not reflect active behavior.
 */
import {
  McpServerNameSchema,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
} from '@memoflow/ai-contracts';

function isWebUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: 'stdio' | 'http';
  readonly command: string;
  readonly args: string;
  readonly savedArgs?: ReadonlyArray<string>;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  readonly oauth: McpOAuthDraft;
}

export interface McpOAuthDraft {
  readonly manual: boolean;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly secretSaved: boolean;
  readonly issuer: string;
  readonly tokenEndpoint: string;
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: '',
  value: '',
  sensitive: true,
});

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === 'stdio' ? transport.env : transport.headers
  ).map((variable) => ({
    id: nextVariableId++,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type === 'http' ? 'http' : 'stdio',
    command: transport?.type === 'stdio' ? transport.command : '',
    args: transport?.type === 'stdio' ? transport.args.join('\n') : '',
    ...(transport?.type === 'stdio' ? { savedArgs: transport.args } : {}),
    url: transport?.type === 'http' ? transport.url : '',
    variables,
    oauth: oauthDraftOf(transport?.type === 'http' ? transport.oauth : undefined),
  };
}

function oauthDraftOf(
  oauth: Extract<McpServerTransport, { type: 'http' }>['oauth'] | undefined,
): McpOAuthDraft {
  return {
    manual: oauth !== undefined,
    clientId: oauth?.clientId ?? '',
    clientSecret:
      oauth?.clientSecret?.valueRedacted === true ? '' : (oauth?.clientSecret?.value ?? ''),
    secretSaved: oauth?.clientSecret?.valueRedacted === true,
    issuer: oauth?.issuer ?? '',
    tokenEndpoint: oauth?.tokenEndpoint ?? '',
  };
}

export const keepsSavedValue = (variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0;

export type McpServerDraftProblem =
  | { readonly field: 'name'; readonly reason: 'invalid' | 'taken' }
  | { readonly field: 'command' | 'url'; readonly reason: 'missing' | 'invalid' }
  | {
      readonly field: 'issuer' | 'tokenEndpoint' | 'clientId';
      readonly reason: 'invalid' | 'missing';
    }
  | {
      readonly field: 'variable';
      readonly id: number;
      readonly reason: 'name' | 'duplicate' | 'value';
    };

const isServerName = (name: string) => McpServerNameSchema.safeParse(name).success;
const VARIABLE_NAME = /^[^\s=:]+$/;
const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;

function isHttpUrl(url: string) {
  if (url.search(ENVIRONMENT_REFERENCE) === 0) return true;
  const filled = url.replace(ENVIRONMENT_REFERENCE, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? '0' : 'x',
  );
  return isWebUrl(filled);
}

export function draftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: 'name', reason: 'invalid' };
  if (taken.has(name)) return { field: 'name', reason: 'taken' };
  if (draft.kind === 'stdio' && draft.command.trim().length === 0) {
    return { field: 'command', reason: 'missing' };
  }
  if (draft.kind === 'http') {
    const url = draft.url.trim();
    if (url.length === 0) return { field: 'url', reason: 'missing' };
    if (!isHttpUrl(url)) return { field: 'url', reason: 'invalid' };
    const { oauth } = draft;
    if (oauth.manual) {
      if (oauth.clientId.trim().length === 0) return { field: 'clientId', reason: 'missing' };
      for (const field of ['issuer', 'tokenEndpoint'] as const) {
        const value = oauth[field].trim();
        if (value.length === 0) continue;
        if (!isWebUrl(value)) return { field, reason: 'invalid' };
      }
    }
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) {
      return { field: 'variable', id: variable.id, reason: 'name' };
    }
    const key = draft.kind === 'http' ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return { field: 'variable', id: variable.id, reason: 'duplicate' };
    seen.add(key);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedValue(variable)) {
      return { field: 'variable', id: variable.id, reason: 'value' };
    }
  }
  return undefined;
}

function variableOf(serverName: string, variable: McpVariableDraft): McpServerVariable {
  const name = variable.name.trim();
  const { savedAs } = variable;
  if (savedAs === undefined || variable.value.length > 0) {
    return { name, value: variable.value, sensitive: variable.sensitive };
  }
  return {
    name,
    value: '',
    sensitive: true,
    valueRedacted: true,
    ...(savedAs === name ? {} : { storedAs: { server: serverName, variable: savedAs } }),
  };
}

function oauthOf(oauth: McpOAuthDraft): Extract<McpServerTransport, { type: 'http' }>['oauth'] {
  const clientId = oauth.clientId.trim();
  if (!oauth.manual || clientId.length === 0) return undefined;
  const clientSecret =
    oauth.clientSecret.length > 0
      ? { value: oauth.clientSecret, sensitive: true }
      : oauth.secretSaved
        ? { value: '', sensitive: true, valueRedacted: true }
        : undefined;
  return {
    clientId,
    ...(oauth.issuer.trim().length === 0 ? {} : { issuer: oauth.issuer.trim() }),
    ...(oauth.tokenEndpoint.trim().length === 0
      ? {}
      : { tokenEndpoint: oauth.tokenEndpoint.trim() }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  };
}

export function configOf(
  draft: McpServerDraft,
  previous?: Pick<McpServerConfig, 'enabled'>,
): McpServerConfig {
  const savedUnder = draft.name.trim();
  const variables = draft.variables.map((variable) => variableOf(savedUnder, variable));
  const transport: McpServerTransport =
    draft.kind === 'stdio'
      ? {
          type: 'stdio',
          command: draft.command.trim(),
          args:
            draft.savedArgs !== undefined && draft.args === draft.savedArgs.join('\n')
              ? [...draft.savedArgs]
              : draft.args.split('\n').filter((arg) => arg.trim().length > 0),
          env: variables,
        }
      : {
          type: 'http',
          url: draft.url.trim(),
          headers: variables,
          ...(() => {
            const oauth = oauthOf(draft.oauth);
            return oauth === undefined ? {} : { oauth };
          })(),
        };
  return { enabled: previous?.enabled ?? true, transport };
}
