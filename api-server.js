#!/usr/bin/env node

/**
 * MCP Server for Generic HTTPS REST / Webhook Endpoints
 * 
 * Allows AI assistants to interact with an arbitrary HTTPS endpoint / API
 * by providing tools: http_get, http_post, http_request, and check_status.
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config();

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');

function log(...args) {
  console.error('[mcp-api-server]', ...args);
}

function loadConfig() {
  let cliEndpoint = null;
  let cliToken = null;
  let cliHeaders = {};

  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--url' && args[i + 1]) {
      cliEndpoint = args[++i];
    } else if (arg === '--token' && args[i + 1]) {
      cliToken = args[++i];
    } else if (arg === '--header' && args[i + 1]) {
      const [key, ...rest] = args[++i].split(':');
      if (key && rest.length > 0) {
        cliHeaders[key.trim()] = rest.join(':').trim();
      }
    } else if (!arg.startsWith('-') && !cliEndpoint) {
      cliEndpoint = arg;
    }
  }

  let fileEndpoint = null;
  let fileToken = null;
  let fileHeaders = {};

  const configPath = path.resolve(process.cwd(), 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (data.endpoint && !data.endpoint.includes('example.com')) {
        fileEndpoint = data.endpoint;
      }
      if (data.authToken) fileToken = data.authToken;
      if (data.headers && typeof data.headers === 'object') {
        fileHeaders = data.headers;
      }
    } catch (e) {
      log('Warning: Failed to parse config.json:', e.message);
    }
  }

  const envEndpoint = process.env.ENDPOINT_URL || process.env.MCP_ENDPOINT || null;
  const envToken = process.env.AUTH_TOKEN || process.env.MCP_TOKEN || null;

  const endpoint = cliEndpoint || envEndpoint || fileEndpoint;
  const authToken = cliToken || envToken || fileToken;
  const defaultHeaders = { ...fileHeaders, ...cliHeaders };

  if (authToken) {
    defaultHeaders['Authorization'] = `Bearer ${authToken}`;
  }

  return { endpoint, defaultHeaders };
}

async function main() {
  const { endpoint, defaultHeaders } = loadConfig();

  if (!endpoint) {
    log('ERROR: No HTTPS endpoint specified!');
    log('Please provide the URL via command argument, config.json, or ENDPOINT_URL in .env');
    process.exit(1);
  }

  let baseUrl = endpoint.trim();
  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    baseUrl = 'https://' + baseUrl;
  }
  const rootUrl = new URL(baseUrl);

  log(`Configured HTTPS Endpoint: ${rootUrl.href}`);

  const server = new Server(
    {
      name: 'https-endpoint-server',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'check_status',
          description: `Checks connectivity and health of the target endpoint (${rootUrl.origin})`,
          inputSchema: {
            type: 'object',
            properties: {
              subpath: {
                type: 'string',
                description: 'Optional sub-path to ping (e.g. /health or /ping)'
              }
            }
          }
        },
        {
          name: 'http_get',
          description: `Sends an HTTP GET request to the endpoint (${rootUrl.origin})`,
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Path or sub-route to append to the base URL (e.g. /api/users or /status)'
              },
              params: {
                type: 'object',
                description: 'URL query parameters as key-value pairs'
              },
              headers: {
                type: 'object',
                description: 'Optional additional HTTP headers'
              }
            }
          }
        },
        {
          name: 'http_post',
          description: `Sends an HTTP POST request to the endpoint (${rootUrl.origin}) with JSON payload`,
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Path or sub-route to append to the base URL (e.g. /api/data or /webhook)'
              },
              body: {
                type: 'object',
                description: 'JSON object payload to send in the request body'
              },
              headers: {
                type: 'object',
                description: 'Optional additional HTTP headers'
              }
            }
          }
        },
        {
          name: 'http_request',
          description: `Sends an arbitrary HTTP request (PUT, DELETE, PATCH, etc.) to the endpoint (${rootUrl.origin})`,
          inputSchema: {
            type: 'object',
            properties: {
              method: {
                type: 'string',
                enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'],
                description: 'HTTP method'
              },
              path: {
                type: 'string',
                description: 'Path or sub-route to append to the base URL'
              },
              params: {
                type: 'object',
                description: 'URL query parameters as key-value pairs'
              },
              body: {
                description: 'Request body (object for JSON, or string)'
              },
              headers: {
                type: 'object',
                description: 'Optional additional HTTP headers'
              }
            },
            required: ['method']
          }
        }
      ]
    };
  });

  // Helper to build request URL
  function buildUrl(subPath, params) {
    let target = new URL(rootUrl.href);
    if (subPath) {
      const cleanPath = subPath.startsWith('/') ? subPath : '/' + subPath;
      target = new URL(cleanPath, target);
    }
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) {
          target.searchParams.set(k, String(v));
        }
      }
    }
    return target;
  }

  // Helper to execute fetch
  async function executeFetch(url, method, reqHeaders, body) {
    const combinedHeaders = {
      ...defaultHeaders,
      ...(reqHeaders || {})
    };

    const fetchOptions = {
      method,
      headers: combinedHeaders
    };

    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'object') {
        if (!combinedHeaders['Content-Type'] && !combinedHeaders['content-type']) {
          combinedHeaders['Content-Type'] = 'application/json';
        }
        fetchOptions.body = JSON.stringify(body);
      } else {
        fetchOptions.body = String(body);
      }
    }

    const startTime = Date.now();
    try {
      const res = await fetch(url.href, fetchOptions);
      const durationMs = Date.now() - startTime;
      const contentType = res.headers.get('content-type') || '';

      let responseData;
      if (contentType.includes('application/json')) {
        responseData = await res.json();
      } else {
        responseData = await res.text();
      }

      return {
        status: res.status,
        statusText: res.statusText,
        durationMs,
        headers: Object.fromEntries(res.headers.entries()),
        data: responseData
      };
    } catch (err) {
      return {
        error: true,
        message: err.message,
        durationMs: Date.now() - startTime
      };
    }
  }

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === 'check_status') {
      const targetUrl = buildUrl(args?.subpath);
      const res = await executeFetch(targetUrl, 'GET', {}, null);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(res, null, 2)
          }
        ]
      };
    }

    if (name === 'http_get') {
      const targetUrl = buildUrl(args?.path, args?.params);
      const res = await executeFetch(targetUrl, 'GET', args?.headers, null);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(res, null, 2)
          }
        ]
      };
    }

    if (name === 'http_post') {
      const targetUrl = buildUrl(args?.path);
      const res = await executeFetch(targetUrl, 'POST', args?.headers, args?.body);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(res, null, 2)
          }
        ]
      };
    }

    if (name === 'http_request') {
      const method = (args?.method || 'GET').toUpperCase();
      const targetUrl = buildUrl(args?.path, args?.params);
      const res = await executeFetch(targetUrl, method, args?.headers, args?.body);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(res, null, 2)
          }
        ]
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('MCP API Server running on stdio');
}

main().catch((err) => {
  log('Fatal error:', err);
  process.exit(1);
});
