const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const { ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { createDeveloperApp } = require('./start.js');

async function testBridgeAndApi() {
  console.log('=== TEST 1: MCP HTTPS Bridge (index.js) ===');

  let sseTransport = null;
  const mockServer = new Server({ name: 'mock-remote', version: '1.0' }, { capabilities: { tools: {} } });
  mockServer.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'remote_ping', description: 'Remote ping tool', inputSchema: { type: 'object' } }]
  }));

  const httpServer = http.createServer(async (req, res) => {
    if (req.url === '/sse') {
      sseTransport = new SSEServerTransport('/message', res);
      await mockServer.connect(sseTransport);
    } else if (req.url.startsWith('/message')) {
      await sseTransport.handlePostMessage(req, res);
    } else {
      res.writeHead(404).end();
    }
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const targetUrl = `http://127.0.0.1:${port}/sse`;

  const child = spawn(process.execPath, ['index.js', targetUrl], {
    stdio: ['pipe', 'pipe', 'inherit']
  });

  let stdoutData = '';
  child.stdout.on('data', chunk => {
    stdoutData += chunk.toString();
  });

  await new Promise(r => setTimeout(r, 600));

  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' }
    }
  }) + '\n');

  await new Promise(r => setTimeout(r, 600));
  assert(stdoutData.includes('mock-remote'), 'Bridge handshake failed');

  stdoutData = '';
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  }) + '\n');

  await new Promise(r => setTimeout(r, 600));
  assert(stdoutData.includes('remote_ping'), 'Bridge tools/list failed');

  child.kill();
  httpServer.close();
  console.log('TEST 1 PASSED');

  console.log('\n=== TEST 2: Generic API MCP Server (api-server.js) ===');
  const apiHttpServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', timestamp: Date.now() }));
    } else {
      res.writeHead(404).end();
    }
  });

  await new Promise(resolve => apiHttpServer.listen(0, '127.0.0.1', resolve));
  const apiPort = apiHttpServer.address().port;
  const apiTargetUrl = `http://127.0.0.1:${apiPort}`;

  const apiChild = spawn(process.execPath, ['api-server.js', apiTargetUrl], {
    stdio: ['pipe', 'pipe', 'inherit']
  });

  let apiStdout = '';
  apiChild.stdout.on('data', chunk => {
    apiStdout += chunk.toString();
  });

  await new Promise(r => setTimeout(r, 600));

  apiChild.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' }
    }
  }) + '\n');

  await new Promise(r => setTimeout(r, 600));

  apiStdout = '';
  apiChild.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'check_status',
      arguments: { subpath: '/health' }
    }
  }) + '\n');

  await new Promise(r => setTimeout(r, 600));
  assert(apiStdout.includes('200') && apiStdout.includes('timestamp'), 'API server test failed');

  apiChild.kill();
  apiHttpServer.close();
  console.log('TEST 2 PASSED');
}

async function testDeveloperServer() {
  console.log('\n=== TEST 3: Remote Developer Server (start.js) ===');
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dev-test-'));
  const secretToken = 'test-secret-token-123';

  const { httpServer, stopAllProcesses } = createDeveloperApp({
    workspaceDir: tempWorkspace,
    defaultWorkdir: tempWorkspace,
    authToken: secretToken
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const endpointUrl = `http://127.0.0.1:${port}/mcp`;

  try {
    // 3a. Verify unauthenticated request is rejected with 401
    const unauthRes = await fetch(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    });
    assert.strictEqual(unauthRes.status, 401, 'Expected 401 without Bearer token');

    // 3b. Connect official StreamableHTTPClientTransport with Bearer token
    const transport = new StreamableHTTPClientTransport(new URL(endpointUrl), {
      requestInit: {
        headers: { Authorization: `Bearer ${secretToken}` }
      }
    });
    const client = new Client({ name: 'test-runner', version: '1.0.0' });
    await client.connect(transport);

    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name);
    for (const expected of [
      'get_system_info', 'get_file_tree', 'read_file', 'write_file', 'edit_file',
      'search_in_files', 'replace_in_files', 'run_terminal_command',
      'start_background_process', 'get_process_logs', 'stop_process', 'check_local_url'
    ]) {
      assert(toolNames.includes(expected), `Missing tool: ${expected}`);
    }
    console.log(`Listed ${toolNames.length} tools via authenticated Streamable HTTP.`);

    // 3c. System info
    const sysRes = await client.callTool({ name: 'get_system_info', arguments: {} });
    const sysInfo = JSON.parse(sysRes.content[0].text);
    assert.strictEqual(sysInfo.workspaceSandbox, tempWorkspace);
    assert(sysInfo.tools.node, 'Expected node version in get_system_info');

    // 3d. Write, read (full and slice), edit, tree, search, replace
    await client.callTool({
      name: 'write_file',
      arguments: {
        path: 'src/app.js',
        content: 'line1\nconst greeting = "Hello oldName";\nline3\nline4\n'
      }
    });

    const sliceRes = await client.callTool({
      name: 'read_file',
      arguments: { path: 'src/app.js', startLine: 2, endLine: 3 }
    });
    assert(sliceRes.content[0].text.includes('Hello oldName'), 'read_file slice failed');
    assert(!sliceRes.content[0].text.includes('line4'), 'read_file slice included extra line');

    const editRes = await client.callTool({
      name: 'edit_file',
      arguments: {
        path: 'src/app.js',
        oldText: 'const greeting = "Hello oldName";',
        newText: 'const greeting = "Hi oldName";'
      }
    });
    assert(!editRes.isError, 'edit_file should succeed');

    const treeRes = await client.callTool({ name: 'get_file_tree', arguments: {} });
    assert(treeRes.content[0].text.includes('src/'), 'get_file_tree missing src/');
    assert(treeRes.content[0].text.includes('app.js'), 'get_file_tree missing app.js');

    const searchRes = await client.callTool({
      name: 'search_in_files',
      arguments: { query: 'oldName' }
    });
    assert(JSON.parse(searchRes.content[0].text).totalMatches === 1, 'search_in_files mismatch');

    await client.callTool({
      name: 'replace_in_files',
      arguments: { findText: 'oldName', replaceWith: 'World', path: '.' }
    });
    const updatedContent = fs.readFileSync(path.join(tempWorkspace, 'src/app.js'), 'utf8');
    assert(updatedContent.includes('Hi World'), 'replace_in_files did not update content');

    // 3e. Sandbox boundary enforcement
    const escapeRes = await client.callTool({
      name: 'read_file',
      arguments: { path: '../outside-secret.txt' }
    });
    assert.strictEqual(escapeRes.isError, true, 'Sandbox should block path traversal outside workspace');
    assert(escapeRes.content[0].text.includes('Access denied'), 'Expected Access denied error');

    // 3f. Terminal command
    const cmdRes = await client.callTool({
      name: 'run_terminal_command',
      arguments: { command: 'node -e "console.log(21 * 2)"' }
    });
    const cmdOut = JSON.parse(cmdRes.content[0].text);
    assert.strictEqual(cmdOut.exitCode, 0);
    assert.strictEqual(cmdOut.stdout, '42');

    // 3g. Background process + check_local_url + stop_process
    const serverScript = `
      const http = require('http');
      const s = http.createServer((req, res) => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ ok: true, url: req.url }));
      });
      s.listen(0, '127.0.0.1', () => console.log('PORT:' + s.address().port));
    `;
    await client.callTool({
      name: 'write_file',
      arguments: { path: 'mini-server.js', content: serverScript }
    });

    const bgRes = await client.callTool({
      name: 'start_background_process',
      arguments: { command: 'node mini-server.js' }
    });
    const bgInfo = JSON.parse(bgRes.content[0].text);
    assert.strictEqual(bgInfo.status, 'running');

    // Wait briefly if PORT log wasn't flushed in first 400ms
    let logsText = bgInfo.initialLogs || '';
    for (let i = 0; i < 5 && !logsText.includes('PORT:'); i++) {
      await new Promise((r) => setTimeout(r, 200));
      const logRes = await client.callTool({
        name: 'get_process_logs',
        arguments: { processId: bgInfo.processId }
      });
      logsText = JSON.parse(logRes.content[0].text).logs;
    }
    const portMatch = logsText.match(/PORT:(\d+)/);
    assert(portMatch, `Expected PORT log from background server, got: ${logsText}`);

    const checkRes = await client.callTool({
      name: 'check_local_url',
      arguments: { url: `http://127.0.0.1:${portMatch[1]}/ping` }
    });
    const checkOut = JSON.parse(checkRes.content[0].text);
    assert.strictEqual(checkOut.status, 200);
    assert(checkOut.bodyPreview.includes('/ping'));

    // Verify check_local_url blocks external hosts
    const blockedUrlRes = await client.callTool({
      name: 'check_local_url',
      arguments: { url: 'https://example.com' }
    });
    assert.strictEqual(blockedUrlRes.isError, true, 'check_local_url should block non-localhost URLs');

    await client.callTool({
      name: 'stop_process',
      arguments: { processId: bgInfo.processId }
    });

    await transport.close();
    console.log('TEST 3 PASSED');
  } finally {
    stopAllProcesses();
    httpServer.close();
    fs.rmSync(tempWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function main() {
  await testBridgeAndApi();
  await testDeveloperServer();
  console.log('\nALL TESTS PASSED SUCCESSFULLY!');
  process.exit(0);
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
