#!/usr/bin/env node

/**
 * Remote MCP Developer Server with Automatic HTTPS Tunnel
 *
 * Exposes local file system, project search/editing, terminal execution,
 * background dev servers, and localhost inspection over Streamable HTTP / SSE
 * so browser-only AI agents can build and test projects on your machine.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec, execFile, execFileSync } = require('child_process');

/**
 * Automatically installs npm dependencies if missing (e.g. fresh clone without npm install).
 */
function ensureDependencies() {
  const required = ['@modelcontextprotocol/sdk/server/index.js', 'dotenv', 'hostc/package.json'];
  const missing = required.some((pkg) => {
    try {
      require.resolve(pkg, { paths: [__dirname] });
      return false;
    } catch (_) {
      return true;
    }
  });

  if (!missing) return;

  console.log('[Setup] Missing dependencies detected. Running "npm install" automatically...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    execFileSync(npmCmd, ['install', '--no-audit', '--no-fund'], {
      cwd: __dirname,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    console.log('[Setup] Dependencies installed successfully.\n');
  } catch (err) {
    console.error('[Setup] Automatic "npm install" failed:', err.message);
    console.error('Please run "npm install" manually in:', __dirname);
    process.exit(1);
  }
}

if (require.main === module) {
  ensureDependencies();
}

require('dotenv').config();

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt',
  '.venv', 'venv', '__pycache__', '.cache', '.turbo', 'coverage'
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.zip', '.tar', '.gz',
  '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.otf',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.db', '.sqlite'
]);

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    port: Number(process.env.PORT) || 3333,
    workspaceDir: process.env.WORKSPACE_DIR || null,
    authToken: process.env.AUTH_TOKEN || null,
    disableAuth: process.env.DISABLE_AUTH === 'true',
    noTunnel: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      opts.workspaceDir = argv[++i];
    } else if ((arg === '--token' || arg === '-t') && argv[i + 1]) {
      opts.authToken = argv[++i];
    } else if (arg === '--no-auth') {
      opts.disableAuth = true;
    } else if (arg === '--no-tunnel') {
      opts.noTunnel = true;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }

  if (!opts.disableAuth && !opts.authToken) {
    opts.authToken = crypto.randomBytes(24).toString('hex');
  }
  if (opts.workspaceDir) {
    opts.workspaceDir = path.resolve(opts.workspaceDir);
  }

  return opts;
}

function printHelp() {
  console.log(`
Remote MCP Developer Server

Usage:
  node start.js [options]

Options:
  -p, --port <number>       Local HTTP port (default: 3333 or PORT env)
  -w, --workspace <path>    Restrict all file/command operations to this directory
  -t, --token <token>       Bearer token for authentication (auto-generated if omitted)
      --no-auth             Disable Bearer token authentication (not recommended for tunnels)
      --no-tunnel           Run local server without opening an HTTPS tunnel
  -h, --help                Show this help message
`);
}

function isSubPath(targetPath, rootDir) {
  const relative = path.relative(rootDir, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function createPathResolver(workspaceDir, defaultWorkdir) {
  const baseRoot = workspaceDir || defaultWorkdir;
  return function resolvePath(userPath, customCwd) {
    const base = customCwd ? resolvePath(customCwd) : baseRoot;
    const resolved = !userPath
      ? base
      : path.isAbsolute(userPath)
        ? path.resolve(userPath)
        : path.resolve(base, userPath);

    if (workspaceDir && !isSubPath(resolved, workspaceDir)) {
      throw new Error(`Access denied: "${resolved}" is outside workspace "${workspaceDir}"`);
    }
    return resolved;
  };
}

function getShellConfig() {
  if (process.platform === 'win32') {
    return { shell: 'powershell.exe' };
  }
  if (process.env.SHELL) {
    return { shell: process.env.SHELL };
  }
  return { shell: fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh' };
}

function openTargetInBrowser(target) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', target], (err) => (err ? reject(err) : resolve()));
    } else if (process.platform === 'darwin') {
      execFile('open', [target], (err) => (err ? reject(err) : resolve()));
    } else {
      execFile('xdg-open', [target], (err) => (err ? reject(err) : resolve()));
    }
  });
}

function checkBinaryVersion(cmd, args) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 3000, shell: process.platform === 'win32' }, (err, stdout, stderr) => {
        if (err) {
          resolve(null);
        } else {
          resolve((stdout || stderr || '').trim().split(/\r?\n/)[0] || 'installed');
        }
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function safeCompareTokens(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createDeveloperApp(config = {}) {
  const defaultWorkdir = config.defaultWorkdir || process.cwd();
  const workspaceDir = config.workspaceDir ? path.resolve(config.workspaceDir) : null;
  const authToken = config.disableAuth ? null : (config.authToken || null);
  const resolvePath = createPathResolver(workspaceDir, defaultWorkdir);

  const backgroundProcesses = new Map();

  function appendLog(procRecord, streamName, chunk) {
    const text = chunk.toString('utf8');
    procRecord.logs.push(`[${streamName}] ${text}`);
    // Keep rolling buffer bounded
    if (procRecord.logs.length > 300) {
      procRecord.logs.splice(0, procRecord.logs.length - 300);
    }
  }

  function terminateProcess(procRecord) {
    return new Promise((resolve) => {
      if (!procRecord || procRecord.status !== 'running') {
        resolve();
        return;
      }
      const pid = procRecord.child.pid;
      if (!pid) {
        resolve();
        return;
      }
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => resolve());
      } else {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch (_) {
          try { procRecord.child.kill('SIGTERM'); } catch (_) {}
        }
        setTimeout(resolve, 150);
      }
    });
  }

  function createMcpServer() {
    const mcpServer = new Server(
      { name: 'remote-mcp-developer-server', version: '2.1.0' },
      { capabilities: { tools: {} } }
    );

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'get_system_info',
            description: 'Returns OS, CPU/memory info, current working directory, sandbox status, and available dev tools (node, npm, python, git).',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'get_file_tree',
            description: 'Returns a recursive project directory tree (ignoring node_modules, .git, dist, build, .venv). Ideal for understanding an entire project in one step.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Root directory path (defaults to workspace)' },
                maxDepth: { type: 'number', description: 'Maximum recursion depth (default: 4)' },
                maxEntries: { type: 'number', description: 'Maximum entries to return (default: 300)' }
              }
            }
          },
          {
            name: 'list_directory',
            description: 'Lists immediate files and subdirectories in a folder.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Folder path to list (relative or absolute)' }
              }
            }
          },
          {
            name: 'read_file',
            description: 'Reads text content of a file. Supports optional startLine and endLine (1-based) for reading large files in chunks.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Path to the file to read' },
                startLine: { type: 'number', description: 'Optional 1-based start line' },
                endLine: { type: 'number', description: 'Optional 1-based end line (inclusive)' }
              },
              required: ['path']
            }
          },
          {
            name: 'write_file',
            description: 'Creates a new file or completely overwrites an existing file. Automatically creates parent directories if needed.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'File path to create or overwrite' },
                content: { type: 'string', description: 'Full text content of the file' }
              },
              required: ['path', 'content']
            }
          },
          {
            name: 'edit_file',
            description: 'Performs a targeted search-and-replace edit inside a single file without rewriting the whole file. Fails if oldText is not found.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Path to the file to edit' },
                oldText: { type: 'string', description: 'Exact text block to replace' },
                newText: { type: 'string', description: 'Replacement text' },
                replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match (default: false)' }
              },
              required: ['path', 'oldText', 'newText']
            }
          },
          {
            name: 'search_in_files',
            description: 'Searches for text or a regex pattern across files in a directory. Ignores node_modules, .git, and binary files.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'The text string or regex pattern to search for' },
                path: { type: 'string', description: 'Directory path to search in (e.g. ./my-project)' },
                dirPath: { type: 'string', description: 'Alternative alias for path' },
                fileExtensions: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional file extensions to filter (e.g. [".js", ".py", ".md"])'
                },
                isRegex: { type: 'boolean', description: 'Whether query is a regular expression' }
              },
              required: ['query']
            }
          },
          {
            name: 'replace_in_files',
            description: 'Finds and replaces exact text across all non-binary files in a directory.',
            inputSchema: {
              type: 'object',
              properties: {
                findText: { type: 'string', description: 'Exact text to find' },
                replaceWith: { type: 'string', description: 'Text to replace it with' },
                path: { type: 'string', description: 'Directory to search and replace in' }
              },
              required: ['findText', 'replaceWith', 'path']
            }
          },
          {
            name: 'create_directory',
            description: 'Creates a directory (and any necessary parent directories).',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Directory path to create' }
              },
              required: ['path']
            }
          },
          {
            name: 'delete_file',
            description: 'Deletes a file or directory.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Path to file or folder to delete' }
              },
              required: ['path']
            }
          },
          {
            name: 'run_terminal_command',
            description: 'Executes a short-lived shell command (PowerShell on Windows, bash/sh on macOS/Linux) and returns stdout/stderr. For long-running dev servers, use start_background_process.',
            inputSchema: {
              type: 'object',
              properties: {
                command: { type: 'string', description: 'Command to execute (e.g. "npm install", "pytest", "git status")' },
                cwd: { type: 'string', description: 'Optional working directory' },
                timeoutMs: { type: 'number', description: 'Optional timeout in ms (default: 60000)' }
              },
              required: ['command']
            }
          },
          {
            name: 'start_background_process',
            description: 'Starts a long-running command in the background (e.g. "npm run dev", "python -m http.server 8000") and returns a processId to inspect logs or stop it later.',
            inputSchema: {
              type: 'object',
              properties: {
                command: { type: 'string', description: 'Command to run in the background' },
                cwd: { type: 'string', description: 'Optional working directory' }
              },
              required: ['command']
            }
          },
          {
            name: 'get_process_logs',
            description: 'Gets status and recent stdout/stderr logs for a background process, or lists all managed processes when processId is omitted.',
            inputSchema: {
              type: 'object',
              properties: {
                processId: { type: 'string', description: 'Optional processId returned by start_background_process' },
                tailLines: { type: 'number', description: 'Number of recent log entries to return (default: 50)' }
              }
            }
          },
          {
            name: 'stop_process',
            description: 'Stops a running background process by processId.',
            inputSchema: {
              type: 'object',
              properties: {
                processId: { type: 'string', description: 'processId to terminate' }
              },
              required: ['processId']
            }
          },
          {
            name: 'check_local_url',
            description: 'Sends an HTTP request to a localhost / 127.0.0.1 URL on this machine so you can verify local dev servers and APIs you started.',
            inputSchema: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'Local URL (e.g. http://localhost:3000/api/health)' },
                method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'], description: 'HTTP method (default: GET)' },
                headers: { type: 'object', description: 'Optional request headers' },
                body: { description: 'Optional request body (string or JSON object)' }
              },
              required: ['url']
            }
          },
          {
            name: 'open_in_browser',
            description: 'Opens a local HTML file or web URL in the user\'s default browser.',
            inputSchema: {
              type: 'object',
              properties: {
                target: { type: 'string', description: 'URL or local HTML file path to open' }
              },
              required: ['target']
            }
          },
          {
            name: 'get_current_time',
            description: 'Returns the current computer time and timezone.',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      };
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        if (name === 'get_system_info') {
          const [nodeVer, npmVer, pythonVer, python3Ver, gitVer] = await Promise.all([
            checkBinaryVersion('node', ['-v']),
            checkBinaryVersion(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['-v']),
            checkBinaryVersion('python', ['--version']),
            checkBinaryVersion('python3', ['--version']),
            checkBinaryVersion('git', ['--version'])
          ]);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                platform: process.platform,
                arch: process.arch,
                release: os.release(),
                shell: getShellConfig().shell,
                defaultWorkdir,
                workspaceSandbox: workspaceDir || 'disabled (full access)',
                tools: {
                  node: nodeVer,
                  npm: npmVer,
                  python: pythonVer || python3Ver,
                  git: gitVer
                }
              }, null, 2)
            }]
          };
        }

        if (name === 'get_file_tree') {
          const rawDir = args?.path || args?.dirPath || args?.directory;
          const rootDir = resolvePath(rawDir);
          if (!fs.existsSync(rootDir)) {
            return { isError: true, content: [{ type: 'text', text: `Directory not found: ${rootDir}` }] };
          }

          const maxDepth = Math.min(Math.max(Number(args?.maxDepth) || 4, 1), 10);
          const maxEntries = Math.min(Math.max(Number(args?.maxEntries) || 300, 1), 1000);
          const lines = [];
          let truncated = false;

          function walk(dir, depth, prefix) {
            if (lines.length >= maxEntries) {
              truncated = true;
              return;
            }
            if (depth > maxDepth) return;

            let entries;
            try {
              entries = fs.readdirSync(dir, { withFileTypes: true })
                .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
            } catch (_) {
              return;
            }

            for (const entry of entries) {
              if (lines.length >= maxEntries) {
                truncated = true;
                return;
              }
              if (entry.isDirectory()) {
                if (IGNORED_DIRS.has(entry.name)) continue;
                lines.push(`${prefix}${entry.name}/`);
                walk(path.join(dir, entry.name), depth + 1, prefix + '  ');
              } else {
                lines.push(`${prefix}${entry.name}`);
              }
            }
          }

          walk(rootDir, 1, '');
          return {
            content: [{
              type: 'text',
              text: `Root: ${rootDir}\n${lines.join('\n')}${truncated ? `\n... (truncated at ${maxEntries} entries)` : ''}`
            }]
          };
        }

        if (name === 'list_directory') {
          const rawDir = args?.path || args?.dirPath || args?.directory;
          const targetDir = resolvePath(rawDir);
          if (!fs.existsSync(targetDir)) {
            return { isError: true, content: [{ type: 'text', text: `Directory not found: ${targetDir}` }] };
          }
          const entries = fs.readdirSync(targetDir, { withFileTypes: true });
          const result = entries.map(e => ({
            name: e.name,
            type: e.isDirectory() ? 'directory' : 'file',
            size: e.isFile() ? fs.statSync(path.join(targetDir, e.name)).size : undefined
          }));
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ directory: targetDir, total: result.length, items: result }, null, 2)
            }]
          };
        }

        if (name === 'read_file') {
          const rawPath = args?.path || args?.filePath || args?.file;
          if (!rawPath) {
            return { isError: true, content: [{ type: 'text', text: 'Error: path is required.' }] };
          }
          const filePath = resolvePath(rawPath);
          if (!fs.existsSync(filePath)) {
            return { isError: true, content: [{ type: 'text', text: `File not found: ${filePath}` }] };
          }
          const content = fs.readFileSync(filePath, 'utf8');
          const lines = content.split(/\r?\n/);

          if (args?.startLine !== undefined || args?.endLine !== undefined) {
            const start = Math.max(1, Number(args.startLine) || 1);
            const end = Math.min(lines.length, Number(args.endLine) || lines.length);
            const slice = lines.slice(start - 1, end);
            return {
              content: [{
                type: 'text',
                text: `File: ${filePath} (lines ${start}-${end} of ${lines.length})\n${slice.join('\n')}`
              }]
            };
          }

          if (content.length > 100000) {
            return {
              content: [{
                type: 'text',
                text: `${content.slice(0, 100000)}\n\n... [Truncated at 100000 chars; total lines: ${lines.length}. Use startLine/endLine to read specific sections.]`
              }]
            };
          }

          return {
            content: [{ type: 'text', text: content }]
          };
        }

        if (name === 'write_file') {
          const rawPath = args?.path || args?.filePath || args?.file;
          if (!rawPath) {
            return { isError: true, content: [{ type: 'text', text: 'Error: path is required.' }] };
          }
          const content = args?.content !== undefined ? args.content : (args?.text || '');
          const filePath = resolvePath(rawPath);
          const dir = path.dirname(filePath);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          fs.writeFileSync(filePath, content, 'utf8');
          return {
            content: [{ type: 'text', text: `Successfully wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${filePath}` }]
          };
        }

        if (name === 'edit_file') {
          const rawPath = args?.path || args?.filePath || args?.file;
          const oldText = args?.oldText;
          const newText = args?.newText;
          if (!rawPath || oldText === undefined || newText === undefined) {
            return { isError: true, content: [{ type: 'text', text: 'Error: path, oldText, and newText are required.' }] };
          }
          const filePath = resolvePath(rawPath);
          if (!fs.existsSync(filePath)) {
            return { isError: true, content: [{ type: 'text', text: `File not found: ${filePath}` }] };
          }
          const original = fs.readFileSync(filePath, 'utf8');
          const parts = original.split(oldText);
          const occurrences = parts.length - 1;

          if (occurrences === 0) {
            return { isError: true, content: [{ type: 'text', text: `oldText not found in ${filePath}` }] };
          }
          if (occurrences > 1 && !args?.replaceAll) {
            return {
              isError: true,
              content: [{ type: 'text', text: `oldText matched ${occurrences} times in ${filePath}. Provide more context or set replaceAll: true.` }]
            };
          }

          const updated = args?.replaceAll ? parts.join(newText) : original.replace(oldText, () => newText);
          fs.writeFileSync(filePath, updated, 'utf8');
          return {
            content: [{ type: 'text', text: `Successfully updated ${filePath} (${args?.replaceAll ? occurrences : 1} replacement(s)).` }]
          };
        }

        if (name === 'search_in_files') {
          const query = args?.query || args?.search || args?.pattern || args?.text;
          if (!query) {
            return { isError: true, content: [{ type: 'text', text: 'Error: query is required.' }] };
          }
          const rawDir = args?.path || args?.dirPath || args?.directory;
          const targetDir = resolvePath(rawDir);
          if (!fs.existsSync(targetDir)) {
            return { isError: true, content: [{ type: 'text', text: `Directory not found: ${targetDir}` }] };
          }

          const results = [];
          const maxResults = 100;
          const regex = args?.isRegex ? new RegExp(query, 'i') : null;

          function scan(dir) {
            if (results.length >= maxResults) return;
            let entries;
            try {
              entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch (_) {
              return;
            }

            for (const entry of entries) {
              if (results.length >= maxResults) return;
              const fullPath = path.join(dir, entry.name);

              if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) {
                  scan(fullPath);
                }
              } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (BINARY_EXTS.has(ext)) continue;
                if (args?.fileExtensions && args.fileExtensions.length > 0) {
                  const matchesExt = args.fileExtensions.some(e => ext === (e.startsWith('.') ? e : '.' + e).toLowerCase());
                  if (!matchesExt) continue;
                }

                try {
                  const content = fs.readFileSync(fullPath, 'utf8');
                  const lines = content.split(/\r?\n/);
                  for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    const isMatch = regex ? regex.test(line) : line.toLowerCase().includes(query.toLowerCase());
                    if (isMatch) {
                      results.push({ file: fullPath, line: i + 1, text: line.trim() });
                      if (results.length >= maxResults) break;
                    }
                  }
                } catch (_) {}
              }
            }
          }

          scan(targetDir);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ query, searchDirectory: targetDir, totalMatches: results.length, matches: results }, null, 2)
            }]
          };
        }

        if (name === 'replace_in_files') {
          const findText = args?.findText;
          const replaceWith = args?.replaceWith;
          const rawDir = args?.path || args?.dirPath || args?.directory;
          const targetDir = resolvePath(rawDir);

          if (!findText || replaceWith === undefined) {
            return { isError: true, content: [{ type: 'text', text: 'findText and replaceWith are required.' }] };
          }
          if (!fs.existsSync(targetDir)) {
            return { isError: true, content: [{ type: 'text', text: `Directory not found: ${targetDir}` }] };
          }

          const modifiedFiles = [];

          function walkAndReplace(dir) {
            let entries;
            try {
              entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch (_) {
              return;
            }

            for (const entry of entries) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) {
                  walkAndReplace(fullPath);
                }
              } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (BINARY_EXTS.has(ext)) continue;
                try {
                  const original = fs.readFileSync(fullPath, 'utf8');
                  if (original.includes(findText)) {
                    const updated = original.split(findText).join(replaceWith);
                    fs.writeFileSync(fullPath, updated, 'utf8');
                    modifiedFiles.push({ file: fullPath, replacements: original.split(findText).length - 1 });
                  }
                } catch (_) {}
              }
            }
          }

          walkAndReplace(targetDir);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ findText, replaceWith, targetDir, totalFilesModified: modifiedFiles.length, modifiedFiles }, null, 2)
            }]
          };
        }

        if (name === 'create_directory') {
          const dirPath = resolvePath(args?.path);
          fs.mkdirSync(dirPath, { recursive: true });
          return {
            content: [{ type: 'text', text: `Successfully created directory: ${dirPath}` }]
          };
        }

        if (name === 'delete_file') {
          const target = resolvePath(args?.path);
          if (!fs.existsSync(target)) {
            return { isError: true, content: [{ type: 'text', text: `Target does not exist: ${target}` }] };
          }
          if (workspaceDir && target === workspaceDir) {
            return { isError: true, content: [{ type: 'text', text: 'Refusing to delete the root workspace directory.' }] };
          }
          const stat = fs.statSync(target);
          if (stat.isDirectory()) {
            fs.rmSync(target, { recursive: true, force: true });
          } else {
            fs.unlinkSync(target);
          }
          return {
            content: [{ type: 'text', text: `Successfully deleted: ${target}` }]
          };
        }

        if (name === 'run_terminal_command') {
          const cmd = args?.command;
          if (!cmd) {
            return { isError: true, content: [{ type: 'text', text: 'Error: command is required.' }] };
          }
          const cwd = resolvePath(args?.cwd);
          const timeout = args?.timeoutMs || 60000;
          const { shell } = getShellConfig();

          return await new Promise((resolve) => {
            exec(cmd, { cwd, timeout, shell }, (error, stdout, stderr) => {
              const output = {
                command: cmd,
                cwd,
                shell,
                exitCode: error ? (error.code || 1) : 0,
                stdout: stdout ? stdout.trim() : '',
                stderr: stderr ? stderr.trim() : '',
                error: error ? error.message : undefined
              };
              resolve({
                content: [{ type: 'text', text: JSON.stringify(output, null, 2) }]
              });
            });
          });
        }

        if (name === 'start_background_process') {
          const cmd = args?.command;
          if (!cmd) {
            return { isError: true, content: [{ type: 'text', text: 'Error: command is required.' }] };
          }
          const cwd = resolvePath(args?.cwd);
          const { shell } = getShellConfig();
          const processId = `proc_${crypto.randomBytes(4).toString('hex')}`;

          const child = spawn(cmd, [], {
            cwd,
            shell,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe']
          });

          const record = {
            processId,
            pid: child.pid,
            command: cmd,
            cwd,
            status: 'running',
            exitCode: null,
            startedAt: new Date().toISOString(),
            logs: [],
            child
          };

          child.stdout.on('data', (chunk) => appendLog(record, 'stdout', chunk));
          child.stderr.on('data', (chunk) => appendLog(record, 'stderr', chunk));
          child.on('exit', (code) => {
            record.status = 'exited';
            record.exitCode = code;
          });
          child.on('error', (err) => {
            record.status = 'error';
            appendLog(record, 'error', err.message);
          });

          backgroundProcesses.set(processId, record);

          // Wait briefly to catch immediate startup errors or initial banner
          await new Promise((r) => setTimeout(r, 400));

          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                processId: record.processId,
                pid: record.pid,
                command: record.command,
                cwd: record.cwd,
                status: record.status,
                exitCode: record.exitCode,
                initialLogs: record.logs.join('')
              }, null, 2)
            }]
          };
        }

        if (name === 'get_process_logs') {
          if (!args?.processId) {
            const list = Array.from(backgroundProcesses.values()).map((p) => ({
              processId: p.processId,
              pid: p.pid,
              command: p.command,
              cwd: p.cwd,
              status: p.status,
              exitCode: p.exitCode,
              startedAt: p.startedAt
            }));
            return {
              content: [{ type: 'text', text: JSON.stringify({ total: list.length, processes: list }, null, 2) }]
            };
          }

          const record = backgroundProcesses.get(args.processId);
          if (!record) {
            return { isError: true, content: [{ type: 'text', text: `Process not found: ${args.processId}` }] };
          }
          const tail = Math.max(1, Number(args?.tailLines) || 50);
          const recentLogs = record.logs.slice(-tail).join('');
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                processId: record.processId,
                pid: record.pid,
                command: record.command,
                status: record.status,
                exitCode: record.exitCode,
                logs: recentLogs
              }, null, 2)
            }]
          };
        }

        if (name === 'stop_process') {
          const record = backgroundProcesses.get(args?.processId);
          if (!record) {
            return { isError: true, content: [{ type: 'text', text: `Process not found: ${args?.processId}` }] };
          }
          await terminateProcess(record);
          record.status = 'stopped';
          return {
            content: [{ type: 'text', text: `Stopped process ${record.processId} (pid: ${record.pid})` }]
          };
        }

        if (name === 'check_local_url') {
          const rawUrl = args?.url;
          if (!rawUrl) {
            return { isError: true, content: [{ type: 'text', text: 'Error: url is required.' }] };
          }
          const parsed = new URL(rawUrl);
          const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
          if (!allowedHosts.has(parsed.hostname)) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Security restriction: check_local_url only permits localhost / 127.0.0.1 / ::1 (got "${parsed.hostname}").` }]
            };
          }

          const method = (args?.method || 'GET').toUpperCase();
          const reqHeaders = { ...(args?.headers || {}) };
          const fetchOpts = { method, headers: reqHeaders };
          if (args?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
            if (typeof args.body === 'object') {
              if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
                reqHeaders['Content-Type'] = 'application/json';
              }
              fetchOpts.body = JSON.stringify(args.body);
            } else {
              fetchOpts.body = String(args.body);
            }
          }

          const res = await fetch(parsed.href, fetchOpts);
          const text = await res.text();
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                url: parsed.href,
                status: res.status,
                statusText: res.statusText,
                headers: Object.fromEntries(res.headers.entries()),
                bodyPreview: text.slice(0, 8000)
              }, null, 2)
            }]
          };
        }

        if (name === 'open_in_browser') {
          const target = args?.target;
          if (!target) {
            return { isError: true, content: [{ type: 'text', text: 'Error: target is required.' }] };
          }
          let finalTarget = target;
          if (!target.startsWith('http://') && !target.startsWith('https://')) {
            finalTarget = resolvePath(target);
          }
          await openTargetInBrowser(finalTarget);
          return {
            content: [{ type: 'text', text: `Opened in browser: ${finalTarget}` }]
          };
        }

        if (name === 'get_current_time') {
          return {
            content: [{ type: 'text', text: `Server time: ${new Date().toISOString()}` }]
          };
        }

        throw new Error(`Unknown tool: ${name}`);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Error executing ${name}: ${err.message}` }]
        };
      }
    });

    return mcpServer;
  }

  const streamableSessions = new Map();

  function getOrCreateStreamableTransport(sessionId) {
    if (sessionId && streamableSessions.has(sessionId)) {
      return streamableSessions.get(sessionId);
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID()
    });

    const server = createMcpServer();
    server.connect(transport);

    transport.onclose = () => {
      if (transport.sessionId) {
        streamableSessions.delete(transport.sessionId);
      }
    };

    return transport;
  }

  let sseTransport = null;
  const sseServer = createMcpServer();

  function isAuthorized(req) {
    if (!authToken) return true;
    const authHeader = req.headers['authorization'] || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const apiKey = req.headers['x-api-key'];
    return safeCompareTokens(bearer, authToken) || safeCompareTokens(apiKey, authToken);
  }

  const httpServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, mcp-session-id, Accept, bypass-tunnel-reminder');
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const urlPath = req.url ? req.url.split('?')[0] : '/';

    if (urlPath === '/' && req.method === 'GET' && !(req.headers.accept && req.headers.accept.includes('text/event-stream'))) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'online',
        name: 'remote-mcp-developer-server',
        authRequired: Boolean(authToken),
        sandbox: workspaceDir ? true : false,
        endpoints: { streamableHttp: '/mcp', sse: '/sse' }
      }, null, 2));
      return;
    }

    if (!isAuthorized(req)) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer'
      });
      res.end(JSON.stringify({
        error: 'unauthorized',
        message: 'Valid Authorization: Bearer <token> header is required.'
      }));
      return;
    }

    const isStreamable =
      urlPath === '/mcp' ||
      urlPath.startsWith('/mcp/') ||
      (urlPath === '/' && (req.method === 'POST' || (req.headers.accept && req.headers.accept.includes('text/event-stream'))));

    if (isStreamable) {
      try {
        const sessionId = req.headers['mcp-session-id'];
        const transport = getOrCreateStreamableTransport(sessionId);
        await transport.handleRequest(req, res);

        if (transport.sessionId && !streamableSessions.has(transport.sessionId)) {
          streamableSessions.set(transport.sessionId, transport);
        }
      } catch (err) {
        console.error('[Streamable HTTP Error]', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }
      return;
    }

    if (urlPath === '/sse') {
      sseTransport = new SSEServerTransport('/message', res);
      await sseServer.connect(sseTransport);
      return;
    }

    if (urlPath.startsWith('/message')) {
      if (sseTransport) {
        await sseTransport.handlePostMessage(req, res);
      } else {
        res.writeHead(400).end('SSE session not active');
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  function stopAllProcesses() {
    for (const record of backgroundProcesses.values()) {
      terminateProcess(record);
    }
  }

  return { httpServer, stopAllProcesses };
}

function saveCurrentUrl(endpointUrl) {
  const candidates = [
    path.join(__dirname, 'CURRENT_URL.txt'),
    path.join(process.cwd(), 'CURRENT_URL.txt')
  ];
  for (const filePath of candidates) {
    try {
      fs.writeFileSync(filePath, endpointUrl, 'utf8');
      return filePath;
    } catch (_) {}
  }
  return null;
}

function checkNodeVersionForTunnel() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 1)) {
    console.warn(`[Warning] Node.js ${process.versions.node} detected. The built-in HTTPS tunnel (hostc) requires Node.js >= 22.1.0.`);
    console.warn('Please upgrade Node.js to v22+ (https://nodejs.org/) or run with --no-tunnel behind your own reverse proxy.');
  }
}

function startHostcTunnel(port, authToken, workspaceDir, state) {
  checkNodeVersionForTunnel();
  console.log('Connecting via Cloudflare-powered tunnel (hostc)...');
  let tunnelProcess;
  try {
    const hostcPkgDir = path.dirname(require.resolve('hostc/package.json', { paths: [__dirname] }));
    const hostcPkg = require(path.join(hostcPkgDir, 'package.json'));
    const hostcBin = path.resolve(hostcPkgDir, hostcPkg.bin.hostc || hostcPkg.bin);
    tunnelProcess = spawn(process.execPath, [hostcBin, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (_) {
    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    tunnelProcess = spawn(npxCmd, ['--yes', 'hostc', String(port)], {
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  }
  state.tunnelProcess = tunnelProcess;

  tunnelProcess.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) console.error('[Tunnel]', msg);
  });

  tunnelProcess.stdout.on('data', (data) => {
    const text = data.toString();
    const match = text.match(/https:\/\/[a-z0-9]+\.hostc\.app/);
    if (match) {
      const endpointUrl = `${match[0]}/mcp`;
      const savedPath = saveCurrentUrl(endpointUrl);

      console.log(`
===================================================================
MCP Developer Server & HTTPS Tunnel are LIVE!
===================================================================

HTTPS Endpoint (Streamable HTTP):
  ${endpointUrl}

Authentication:
  ${authToken ? `Bearer Token: ${authToken}` : 'DISABLED (--no-auth)'}

Workspace Sandbox:
  ${workspaceDir || 'Disabled (full PC access; pass --workspace <dir> to restrict)'}

Saved URL file:
  ${savedPath || '(could not write file)'}

Available tools:
  - get_system_info          - check OS, runtime versions, and workspace
  - get_file_tree            - recursive project directory tree
  - list_directory           - list files in a folder
  - read_file                - read full file or line range
  - write_file               - create or overwrite a file
  - edit_file                - targeted search-and-replace inside a file
  - search_in_files          - search text/regex across files
  - replace_in_files         - bulk text replacement across a folder
  - create_directory / delete_file
  - run_terminal_command     - run short-lived shell commands
  - start_background_process / get_process_logs / stop_process
  - check_local_url          - test localhost HTTP servers from the machine
  - open_in_browser          - open URL or local HTML file in browser

Press Ctrl + C to stop server and tunnel.
===================================================================
`);
    }
  });

  tunnelProcess.on('close', (code) => {
    if (state.shuttingDown) return;
    console.log(`[Tunnel] Closed (code ${code}). Reconnecting in 3 seconds...`);
    setTimeout(() => startHostcTunnel(port, authToken, workspaceDir, state), 3000);
  });

  tunnelProcess.on('error', (err) => {
    if (state.shuttingDown) return;
    console.error('[Tunnel Error]', err.message);
    setTimeout(() => startHostcTunnel(port, authToken, workspaceDir, state), 3000);
  });
}

async function main() {
  const opts = parseCliArgs();
  const { httpServer, stopAllProcesses } = createDeveloperApp({
    workspaceDir: opts.workspaceDir,
    authToken: opts.authToken,
    disableAuth: opts.disableAuth
  });

  await new Promise((resolve, reject) => {
    httpServer.listen(opts.port, '0.0.0.0', resolve);
    httpServer.on('error', reject);
  });

  console.log(`Local MCP server listening on http://localhost:${opts.port}/mcp`);

  const state = { tunnelProcess: null, shuttingDown: false };

  if (opts.noTunnel) {
    console.log(`Auth Token: ${opts.authToken || 'DISABLED (--no-auth)'}`);
    console.log(`Workspace Sandbox: ${opts.workspaceDir || 'Disabled'}`);
  } else {
    startHostcTunnel(opts.port, opts.authToken, opts.workspaceDir, state);
  }

  const cleanup = () => {
    state.shuttingDown = true;
    console.log('\nShutting down server and tunnel...');
    stopAllProcesses();
    if (state.tunnelProcess) {
      try { state.tunnelProcess.kill(); } catch (_) {}
    }
    try { httpServer.close(); } catch (_) {}
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = {
  createDeveloperApp,
  parseCliArgs,
  createPathResolver
};
