import { McpServer, ResourceTemplate, fromJsonSchema } from '@modelcontextprotocol/server';
import { prompts, resourceTemplates, resources, tools, upstreamBaseUrl } from './catalog.js';
import { customHandlers } from './custom/index.js';
import { tracer, toolCalls, toolCallDuration } from './telemetry.js';
import { logError } from './logger.js';


type Arguments = Record<string, unknown>;
let consecutiveFailures = 0; let circuitOpenUntil = 0;
const retryEnabled = true; const circuitEnabled = false; const timeoutEnabled = true;
const upstreamAuth: string = 'NONE'; const upstreamApiKeyHeader = 'X-API-Key'; const upstreamApiKeyQuery: string = '';
let cachedToken: { value: string; clientId: string; expiresAt: number } | undefined;
function value(args: Arguments, name: string): unknown { return args[name]; }
// An argument the caller left out takes the default its inputSchema property declares (an OpenAPI
// parameter's default, for example), so the upstream request carries it. A value the caller sent is
// kept as it is, null, false, 0 and "" included.
function withDefaults(tool: any, args: Arguments): Arguments {
  const properties = tool?.inputSchema?.properties;
  if (!properties || typeof properties !== 'object' || !args || typeof args !== 'object') return args;
  let filled: Arguments | undefined;
  for (const [name, schema] of Object.entries(properties as Record<string, any>)) {
    if (!schema || typeof schema !== 'object' || !Object.prototype.hasOwnProperty.call(schema, 'default')) continue;
    if (args[name] !== undefined || schema.default === undefined) continue;
    filled ??= { ...args };
    filled[name] = JSON.parse(JSON.stringify(schema.default));
  }
  return filled ?? args;
}
function encode(v: unknown): string { return encodeURIComponent(String(v)); }
// One path segment of the upstream URL. "." and ".." are not encoded by encodeURIComponent, and a URL
// parser would resolve them, so a caller could step out of the path the binding names.
function pathSegment(name: string, v: unknown): string {
  const text = String(v);
  if (text === '.' || text === '..') throw new Error(`The value of ${name} must not be "." or ".."`);
  return encodeURIComponent(text);
}
/** Every call below may carry a credential, so none follows a redirect: the new address could be anyone's. */
function refuseRedirect(who: string, response: Response): void {
  if (response.status < 300 || response.status > 399) return;
  const failure = new Error(`${who} ${response.status}: a redirect is not followed, because the request may carry a credential. Use the address the API answers at`) as Error & { status?: number };
  failure.status = response.status;
  throw failure;
}
function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

function invokeBuiltin(tool: any, args: Arguments): unknown {
  const binding = tool.builtin;
  switch (binding.operation) {
    case 'ECHO': return value(args, String(binding.argument));
    case 'CONSTANT': return binding.value;
    case 'TEMPLATE': return String(binding.template).replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g,
      (_match: string, name: string) => String(value(args, name) ?? ''));
    case 'CURRENT_TIME': return { timestamp: new Date().toISOString() };
    default: throw new Error(`Unsupported builtin operation ${String(binding.operation)}`);
  }
}

async function invokeDatabase(_tool: any, _args: Arguments): Promise<unknown> {
  throw new Error('This bundle was not generated with database support');
}

const extraUpstreamHeaders: Array<{ name: string; kind: string; value?: string; env?: string }> = [];
async function upstreamAuthHeaders(): Promise<Record<string, string>> {
  const headers = await upstreamCredentialHeaders();
  for (const extra of extraUpstreamHeaders) {
    if (extra.kind === 'STATIC') headers[extra.name] = extra.value as string;
    else if (extra.kind === 'SECRET') {
      const secret = process.env[extra.env as string];
      if (!secret) throw new Error(`${extra.env} must be set`);
      headers[extra.name] = secret;
    } else headers[extra.name] = (await import('node:crypto')).randomUUID();
  }
  return headers;
}

const maskResourceErrors = true;
const resourceMaxBytes = Number(process.env.RESOURCE_MAX_BYTES ?? 1048576);

/** The values that start with what has been typed, ignoring case; the SDK caps the list it returns. */
function completeFrom(values: string[]): (value: string) => string[] {
  return (value: string) => {
    const typed = String(value ?? '').toLowerCase();
    return values.filter(candidate => candidate.toLowerCase().startsWith(typed));
  };
}

function templateCompletions(resource: any): Record<string, (value: string) => string[] | Promise<string[]>> | undefined {
  const declared = resource.completions as Record<string, string[]> | undefined;
  const asked = resource.completionFrom as Record<string, any> | undefined;
  if (!declared && !asked) return undefined;
  return Object.fromEntries([
    ...Object.entries(declared ?? {}).map(([name, values]) => [name, completeFrom(values)]),
    ...Object.entries(asked ?? {}).map(([name, source]) => [name, (value: string) => completeFromUpstream(source, value)])]);
}

/**
 * Values the target API offers for what has been typed: a GET whose only argument is `value`. The answer is
 * an array, or an object whose itemsField is one; an item is a value, or an object whose valuesField is.
 * A failed read offers nothing rather than failing the client's typing.
 */
async function completeFromUpstream(source: any, value: string): Promise<string[]> {
  try {
    const data: any = await invoke({ bindingType: 'HTTP', http: source.http }, { value: String(value ?? '') });
    const items: unknown[] = Array.isArray(data) ? data
      : source.itemsField && data && Array.isArray(data[source.itemsField]) ? data[source.itemsField] : [];
    const values: string[] = [];
    for (const item of items) {
      const picked = item !== null && typeof item === 'object' && source.valuesField
        ? (item as Record<string, unknown>)[source.valuesField] : item;
      if (['string', 'number', 'boolean'].includes(typeof picked) && !values.includes(String(picked))) values.push(String(picked));
    }
    return values;
  } catch (error) {
    logError('completion_failed', { message: error instanceof Error ? error.message : 'Completion failed' });
    return [];
  }
}

/** A value taken from a URI arrives percent-encoded; it is decoded once, so it is the value the caller meant. */
function decodeVariable(name: string, raw: string): string {
  const invalid = new Error(`The value of ${name} is not valid percent-encoding`);
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) throw invalid;
  try { return decodeURIComponent(raw); } catch { throw invalid; }
}

/** A resource whose content lives in the upstream API: every read is a fresh GET, never stored text. */
async function readUpstreamResource(resource: any, uri: string, variables: Record<string, string | string[]>) {
  try {
    const args: Arguments = {};
    for (const [name, raw] of Object.entries(variables)) args[name] = decodeVariable(name, [raw].flat().join(','));
    const data = await invoke({ bindingType: 'HTTP', http: resource.http }, args);
    const text = data === null || data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data);
    if (Buffer.byteLength(text) > resourceMaxBytes) {
      throw new Error(`The upstream answer is larger than the ${resourceMaxBytes} bytes a resource may return`);
    }
    return { uri, mimeType: resource.mimeType, text };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Resource read failed';
    logError('resource_read_failed', { resource: resource.name, message: maskResourceErrors ? 'Resource read failed' : rawMessage });
    throw new Error(maskResourceErrors ? 'Resource read failed' : rawMessage);
  }
}
function promptArgsSchema(prompt: any): any {
  const declared: any[] = prompt.arguments ?? [];
  const properties = Object.fromEntries(declared.map((arg: any) =>
    [arg.name, { type: 'string', description: arg.description }]));
  const required = declared.filter((arg: any) => arg.required).map((arg: any) => arg.name);
  return fromJsonSchema({ type: 'object', properties, required, additionalProperties: false });
}

// The API is called without a credential.
async function upstreamValues(): Promise<{ apiKey?: string; clientId?: string; clientSecret?: string; tokenUrl?: string; scopes?: string[]; username?: string; password?: string; token?: string }> {
  return {};
}


async function upstreamCredentialHeaders(): Promise<Record<string, string>> {
  if (upstreamAuth === 'NONE') return {};
  const values = await upstreamValues();
  if (upstreamAuth === 'BASIC') {
    if (!values.username || !values.password) throw new Error('UPSTREAM_USERNAME and UPSTREAM_PASSWORD are required');
    return { authorization: `Basic ${Buffer.from(`${values.username}:${values.password}`).toString('base64')}` };
  }
  if (upstreamAuth === 'BEARER') {
    if (!values.token) throw new Error('UPSTREAM_BEARER_TOKEN must be set');
    return { authorization: `Bearer ${values.token}` };
  }
  if (upstreamAuth === 'API_KEY') {
    if (!values.apiKey) throw new Error('UPSTREAM_API_KEY is required');
    // a key that goes in the query string is added to the URL instead (upstreamCredentialQuery)
    return upstreamApiKeyQuery ? {} : { [upstreamApiKeyHeader]: values.apiKey };
  }
  const clientId = values.clientId; const clientSecret = values.clientSecret;
  if (!clientId || !clientSecret) throw new Error('UPSTREAM_CLIENT_ID and UPSTREAM_CLIENT_SECRET are required');
  // a token got with a client that has since been replaced is not used again
  if (cachedToken && cachedToken.clientId === clientId && cachedToken.expiresAt > Date.now() + 30000)
    return { authorization: `Bearer ${cachedToken.value}` };
  const form = new URLSearchParams({ grant_type: 'client_credentials' });
  const configuredScopes = '';
  const scopes = configuredScopes || (values.scopes ?? []).join(' '); if (scopes) form.set('scope', scopes);
  const configuredTokenUrl: string = '';
  const tokenUrl = configuredTokenUrl || values.tokenUrl || process.env.UPSTREAM_TOKEN_URL || '';
  if (!tokenUrl) throw new Error('No upstream token endpoint is configured');
  const response = await fetch(tokenUrl, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded',
    authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` }, body: form,
    signal: timeoutEnabled ? AbortSignal.timeout(Number(process.env.UPSTREAM_TIMEOUT_MS ?? 10000)) : undefined });
  if (!response.ok) throw new Error(`Upstream token endpoint returned ${response.status}`);
  // Apigee token proxies may name the field access-token; both spellings are read
  const token = await response.json() as { access_token?: string; 'access-token'?: string; expires_in?: number | string };
  const accessToken = token.access_token ?? token['access-token'];
  if (!accessToken) throw new Error('Upstream token response has no access_token');
  cachedToken = { value: accessToken, clientId, expiresAt: Date.now() + (Number(token.expires_in ?? 300) || 300) * 1000 };
  return { authorization: `Bearer ${cachedToken.value}` };
}

async function upstreamCredentialQuery(): Promise<Record<string, string>> {
  if (upstreamAuth !== 'API_KEY' || !upstreamApiKeyQuery) return {};
  const values = await upstreamValues();
  if (!values.apiKey) throw new Error('UPSTREAM_API_KEY is required');
  return { [upstreamApiKeyQuery]: values.apiKey };
}

async function invokeCustom(tool: any, args: Arguments): Promise<unknown> {
  const handler = customHandlers[tool.custom.handler as string];
  if (!handler) throw new Error(`No handler named ${String(tool.custom.handler)} is registered`);
  return handler(args as Record<string, unknown>);
}

async function invokeConnector(tool: any, args: Arguments): Promise<unknown> {
  const connector = tool.connector;
  const request = connector.request;
  let path = request.path as string;
  for (const name of request.pathParams ?? []) path = path.replace(`{${name}}`, pathSegment(name, value(args, name)));
  const url = new URL(path);
  for (const binding of request.query ?? []) if (value(args, binding.arg) !== undefined)
    url.searchParams.set(binding.name, String(value(args, binding.arg)));
  // No token is required for providers/operations that allow unauthenticated access
  // (e.g. GitHub's public-repo reads); the upstream API rejects the call itself,
  // with a clear status, when a token actually is needed.
  const token = process.env[`CONNECTOR_${connector.provider}_TOKEN`];
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  // GitHub's REST API requires this versioned Accept header and recommends pinning the
  // API version explicitly; every other provider ignores both.
  if (connector.provider === 'GITHUB') {
    headers.accept = 'application/vnd.github+json';
    headers['x-github-api-version'] = '2022-11-28';
  }
  for (const binding of request.headers ?? []) if (value(args, binding.arg) !== undefined)
    headers[binding.name] = String(value(args, binding.arg));
  const bodyValue = request.bodyArg ? value(args, request.bodyArg) : undefined;
  let body: string | undefined;
  // Stripe's API only accepts form-encoded bodies; every other connector here uses JSON.
  if (bodyValue !== undefined && connector.provider === 'STRIPE') {
    const form = new URLSearchParams();
    for (const [key, entryValue] of Object.entries(bodyValue as Record<string, unknown>))
      if (entryValue !== undefined) form.set(key, String(entryValue));
    body = form.toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  } else if (bodyValue !== undefined) {
    body = JSON.stringify(bodyValue);
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, { method: request.method, headers, body, redirect: 'manual' });
  refuseRedirect(`Connector ${connector.provider}`, response);
  const text = await response.text();
  let data: unknown = text; try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!response.ok) throw new Error(`Connector ${connector.provider} ${response.status}: ${text.slice(0, 500)}`);
  return data;
}

async function invoke(tool: any, args: Arguments): Promise<unknown> {
  args = withDefaults(tool, args);
  if (tool.bindingType === 'BUILTIN') return invokeBuiltin(tool, args);
  if (tool.bindingType === 'DATABASE') return invokeDatabase(tool, args);
  if (tool.bindingType === 'CONNECTOR_SDK') return invokeConnector(tool, args);
  if (tool.bindingType === 'CUSTOM') return invokeCustom(tool, args);
  if (tool.bindingType !== 'HTTP') throw new Error(`Unsupported binding ${String(tool.bindingType)}`);
  if (circuitEnabled && Date.now() < circuitOpenUntil) throw new Error('Upstream circuit is open');
  let path = tool.http.path as string;
  for (const name of tool.http.pathParams ?? []) path = path.replace(`{${name}}`, pathSegment(name, value(args, name)));
  const relativePath = path.startsWith('/') ? path.slice(1) : path;
  // UPSTREAM_BASE_URL (documented in .env.example) re-points a deployed server without regenerating it.
  const baseUrl = process.env.UPSTREAM_BASE_URL || upstreamBaseUrl;
  const url = new URL(relativePath, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  for (const binding of tool.http.query ?? []) if (value(args, binding.arg) !== undefined)
    url.searchParams.set(binding.name, String(value(args, binding.arg)));
  for (const [name, key] of Object.entries(await upstreamCredentialQuery())) url.searchParams.set(name, key);
  const headers: Record<string, string> = { accept: 'application/json', ...await upstreamAuthHeaders() };
  for (const binding of tool.http.headers ?? []) if (value(args, binding.arg) !== undefined)
    headers[binding.name] = String(value(args, binding.arg));
  const body = tool.http.bodyArg && value(args, tool.http.bodyArg) !== undefined
    ? JSON.stringify(value(args, tool.http.bodyArg)) : undefined;
  if (body) headers['content-type'] = 'application/json';
  const attempts = retryEnabled ? Number(process.env.UPSTREAM_MAX_ATTEMPTS ?? 3) : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = timeoutEnabled
      ? setTimeout(() => controller.abort(), Number(process.env.UPSTREAM_TIMEOUT_MS ?? 10000)) : undefined;
    try {
      const response = await fetch(url, { method: tool.http.method, headers, body, signal: controller.signal, redirect: 'manual' });
      refuseRedirect('Upstream', response);
      const text = await response.text();
      let data: unknown = text; try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
      if (!response.ok) {
        const failure = new Error(`Upstream ${response.status}: ${text.slice(0, 500)}`) as Error & { status?: number };
        failure.status = response.status;
        throw failure;
      }
      consecutiveFailures = 0; return data;
    } catch (error) {
      consecutiveFailures++;
      if (circuitEnabled && consecutiveFailures >= Number(process.env.UPSTREAM_BREAKER_THRESHOLD ?? 5))
        circuitOpenUntil = Date.now() + Number(process.env.UPSTREAM_BREAKER_RESET_MS ?? 30000);
      // Automatic retries are limited to safe methods and transient failures (network error, timeout,
      // 408, 429, 502, 503, 504). A write is never repeated, and a permanent 4xx is never repeated.
      const status = (error as { status?: number }).status;
      const safeMethod = ['GET', 'HEAD'].includes(String(tool.http.method).toUpperCase());
      const transient = status === undefined || [408, 429, 502, 503, 504].includes(status);
      if (!safeMethod || !transient || attempt + 1 >= attempts) throw error;
      await delay(100 * (2 ** attempt));
    } finally { if (timer) clearTimeout(timer); }
  }
  throw new Error('Upstream invocation exhausted all attempts');
}

export async function invokeToolForTest(name: string, args: Arguments): Promise<unknown> {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  return invoke(tool, args);
}

export function createServer(): McpServer {
  const server = new McpServer({ name: 'weather-forecast', version: '1.0.0' });
  for (const tool of tools) server.registerTool(tool.name, {
    description: tool.description,
    inputSchema: fromJsonSchema(tool.inputSchema),
    ...(tool.annotations && Object.keys(tool.annotations).length ? { annotations: tool.annotations } : {}),
    ...(tool.outputSchema && Object.keys(tool.outputSchema).length
      ? { outputSchema: fromJsonSchema(tool.outputSchema) } : {})
  }, async (args: unknown) => { const startedAt = process.hrtime.bigint(); return tracer.startActiveSpan(`mcp.tool.${tool.name}`, async span => {
    try {
      const result = await invoke(tool, (args ?? {}) as Arguments);
      toolCalls.inc({ tool: tool.name, status: 'success' });
      // A declared outputSchema describes the result itself, so the result is returned as-is. Without
      // one, the result may be an array or scalar, so it is wrapped to stay a JSON object.
      const declaredOutput = Boolean(tool.outputSchema && Object.keys(tool.outputSchema).length);
      const structured = declaredOutput ? (result as Record<string, unknown>) : { result };
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: structured };
    } catch (error) {
      toolCalls.inc({ tool: tool.name, status: 'error' });
      const rawMessage = error instanceof Error ? error.message : 'Tool invocation failed';
      const message = true ? 'Tool invocation failed' : rawMessage;
      logError('tool_call_failed', { tool: tool.name, message });
      return { isError: true, content: [{ type: 'text' as const, text: message }] };
    } finally {
      toolCallDuration.observe({ tool: tool.name }, Number(process.hrtime.bigint() - startedAt) / 1e9);
      span.end();
    }
  }); });
  const resourceContents = (resource: any, uri: string) => resource.blob !== undefined
    ? { uri, mimeType: resource.mimeType, blob: resource.blob as string }
    : { uri, mimeType: resource.mimeType, text: String(resource.text) };
  for (const resource of resources) server.registerResource(resource.name, resource.uri, {
    description: resource.description,
    mimeType: resource.mimeType
  }, async (uri: URL) => ({ contents: [resource.http
    ? await readUpstreamResource(resource, uri.href, {}) : resourceContents(resource, uri.href)] }));
  for (const resource of resourceTemplates) server.registerResource(resource.name,
    new ResourceTemplate(resource.uriTemplate, { list: undefined, complete: templateCompletions(resource) }), {
    description: resource.description,
    mimeType: resource.mimeType
  }, async (uri: URL, variables: Record<string, string | string[]>) => {
    if (resource.http) return { contents: [await readUpstreamResource(resource, uri.href, variables)] };
    const text = String(resource.text ?? '').replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g,
      (_match: string, name: string) => String([variables[name]].flat().join(',')));
    return { contents: [resourceContents({ ...resource, text }, uri.href)] };
  });
  for (const prompt of prompts) {
    server.registerPrompt(prompt.name, {
      description: prompt.description,
      argsSchema: promptArgsSchema(prompt)
    }, async (rawArgs: unknown) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const fill = (template: string) => template.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g,
        (_match: string, name: string) => String(args[name] ?? ''));
      return { description: prompt.description, messages: (prompt.messages as any[]).map(message => ({
        role: message.role, content: { type: 'text' as const, text: fill(String(message.template)) } })) };
    });
  }
  return server;
}
