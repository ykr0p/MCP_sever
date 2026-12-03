#!/usr/bin/env node

/**
 * MCP HTTPS Bridge / Proxy Server
 * 
 * Bridges a local stdio MCP client (Claude Desktop, Cursor, Antigravity, etc.)
 * to a remote MCP Server hosted at an HTTPS endpoint (SSE or Streamable HTTP).
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config();

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

// Helper to log to stderr (NEVER use stdout in stdio MCP servers!)
function log(...args) {
  console.error('[mcp-https-bridge]', ...args);
}

// 1. Resolve configuration
function loadConfig() {
  let cliEndpoint = null;
  let cliTransport = null;
  let cliToken = null;
  let cliHeaders = {};

  // Parse command line arguments first (highest priority)
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--url' && args[i + 1]) {
      cliEndpoint = args[++i];
    } else if (arg === '--transport' && args[i + 1]) {
      cliTransport = args[++i];
    } else if (arg === '--token' && args[i + 1]) {
      cliToken = args[++i];
    } else if (arg === '--header' && args[i + 1]) {
      const [key, ...rest] = args[++i].split(':');
      if (key && rest.length > 0) {
        cliHeaders[key.trim()] = rest.join(':').trim();
      }
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (!arg.startsWith('-') && !cliEndpoint) {
      cliEndpoint = arg;
    }
  }

  // File configuration (lowest priority)
  let fileEndpoint = null;
  let fileTransport = null;
  let fileToken = null;
  let fileHeaders = {};

  const configPath = path.resolve(process.cwd(), 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const fileData = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (fileData.endpoint && !fileData.endpoint.includes('example.com')) {
        fileEndpoint = fileData.endpoint;
      }
      if (fileData.transport) fileTransport = fileData.transport;
      if (fileData.authToken) fileToken = fileData.authToken;
      if (fileData.headers && typeof fileData.headers === 'object') {
        fileHeaders = fileData.headers;
      }
    } catch (e) {
      log('Warning: Failed to parse config.json:', e.message);
    }
  }

  // Environment variables
  const envEndpoint = process.env.ENDPOINT_URL || process.env.MCP_ENDPOINT || null;
  const envTransport = process.env.MCP_TRANSPORT || null;
  const envToken = process.env.AUTH_TOKEN || process.env.MCP_TOKEN || null;

  // Resolve with proper priority: CLI > ENV > Config File
  const endpoint = cliEndpoint || envEndpoint || fileEndpoint;
  const transport = cliTransport || envTransport || fileTransport || 'auto';
  const authToken = cliToken || envToken || fileToken;
  const headers = { ...fileHeaders, ...cliHeaders };

  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  return { endpoint, transport, headers };
}

function printHelp() {
  console.error(`
Usage:
  node index.js <HTTPS_ENDPOINT_URL> [options]

Options:
  --url <url>              Remote MCP server HTTPS endpoint
  --transport <auto|sse|http> Transport type (default: auto)
  --token <token>          Bearer token for Authorization header
  --header "Name: Value"   Additional custom HTTP header
  --help, -h               Show this help message

Configuration sources (priority order):
  1. CLI arguments (--url https://...)
  2. Environment variables (ENDPOINT_URL / MCP_ENDPOINT, AUTH_TOKEN in .env)
  3. config.json ({"endpoint": "https://...", "headers": {...}})

Examples:
  node index.js https://my-server.com/sse
  node index.js https://my-server.com/mcp --token my_secret_token
`);
}

async function detectTransport(urlObj, headers) {
  // If explicitly designated by URL pathname
  const pathname = urlObj.pathname.toLowerCase();
  if (pathname.endsWith('/sse') || pathname.includes('sse')) {
    return 'sse';
  }

  // Probe endpoint to see if it responds with text/event-stream
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(urlObj.href, {
      method: 'GET',
      headers: { ...headers, 'Accept': 'text/event-stream' },
      signal: controller.signal
    });
    clearTimeout(timeout);

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) {
      return 'sse';
    }
  } catch (probeErr) {
    // If probe fails (e.g. GET not allowed, or network), fallback to streamable-http
  }

  return 'streamable-http';
}

async function createClientTransport(urlStr, transportType, headers) {
  const urlObj = new URL(urlStr);
  let resolvedType = transportType;

  if (resolvedType === 'auto') {
    resolvedType = await detectTransport(urlObj, headers);
    log(`Auto-detected transport: ${resolvedType}`);
  }

  const requestInit = {
    headers: headers
  };

  if (resolvedType === 'sse') {
    return new SSEClientTransport(urlObj, {
      requestInit,
      eventSourceInit: {
        headers: headers
      }
    });
  } else {
    return new StreamableHTTPClientTransport(urlObj, {
      requestInit
    });
  }
}

async function main() {
  const { endpoint, transport, headers } = loadConfig();

  if (!endpoint) {
    log('ERROR: No HTTPS endpoint URL specified!');
    log('Please provide the endpoint URL via:');
    log('  1. Command line argument: node index.js https://your-server.com/sse');
    log('  2. Environment variable in .env: ENDPOINT_URL=https://your-server.com/sse');
    log('  3. In config.json: { "endpoint": "https://your-server.com/sse" }');
    log('');
    printHelp();
    process.exit(1);
  }

  let fullUrl = endpoint.trim();
  if (!fullUrl.startsWith('http://') && !fullUrl.startsWith('https://')) {
    fullUrl = 'https://' + fullUrl;
  }

  log(`Connecting to remote MCP server: ${fullUrl} (transport: ${transport})...`);

  let clientTransport;
  try {
    clientTransport = await createClientTransport(fullUrl, transport, headers);
  } catch (err) {
    log('Failed to initialize client transport:', err.message);
    process.exit(1);
  }

  const stdioTransport = new StdioServerTransport();

  // Message queue for buffering messages arriving before remote transport connects
  const messageQueue = [];
  let isConnected = false;

  stdioTransport.onmessage = async (msg) => {
    if (!isConnected) {
      messageQueue.push(msg);
    } else {
      try {
        await clientTransport.send(msg);
      } catch (err) {
        log('Error forwarding message to remote server:', err.message);
      }
    }
  };

  clientTransport.onmessage = async (msg) => {
    try {
      await stdioTransport.send(msg);
    } catch (err) {
      log('Error forwarding message to stdio client:', err.message);
    }
  };

  clientTransport.onerror = (err) => {
    log('Remote MCP connection error:', err.message);
  };

  clientTransport.onclose = () => {
    log('Remote connection closed.');
    process.exit(0);
  };

  stdioTransport.onerror = (err) => {
    log('Stdio transport error:', err.message);
  };

  stdioTransport.onclose = async () => {
    log('Stdio client disconnected. Shutting down...');
    try {
      await clientTransport.close();
    } catch (_) {}
    process.exit(0);
  };

  // Start transports
  try {
    await stdioTransport.start();
    log('Stdio transport started.');

    await clientTransport.start();
    isConnected = true;
    log('Connected to remote MCP server successfully!');

    // Drain queued messages
    while (messageQueue.length > 0) {
      const queuedMsg = messageQueue.shift();
      await clientTransport.send(queuedMsg);
    }
  } catch (err) {
    log('Connection failed:', err.message);
    process.exit(1);
  }

  // Handle process termination
  const cleanup = async () => {
    log('Exiting...');
    try {
      await clientTransport.close();
      await stdioTransport.close();
    } catch (_) {}
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

main().catch((err) => {
  log('Fatal error:', err);
  process.exit(1);
});
