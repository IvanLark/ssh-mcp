#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SESSION_TTL_MS,
  PACKAGE_VERSION,
  log,
} from './config.js';
import { installProcessHandlers } from './session.js';
import { createMcpServer, execSshCommand } from './tools.js';

// ---------------------------------------------------------------------------
// 对外导出（单测与兼容旧 import 路径）
// ---------------------------------------------------------------------------

export {
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  DEFAULT_KEEPALIVE_COUNT_MAX,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_FILE_READ_BYTES,
  DEFAULT_MAX_FILE_WRITE_BYTES,
  DEFAULT_READ_LINE_LIMIT,
  DEFAULT_MAX_LINE_LENGTH,
  DEFAULT_MAX_LIST_DIR_ENTRIES,
  DEFAULT_SEARCH_HEAD_LIMIT,
  DEFAULT_MAX_TRANSFER_BYTES,
  DEFAULT_COMMAND_IDLE_STALL_MS,
  SHELL_HEALTH_PING_TIMEOUT_MS,
  SHELL_HEALTH_PING_INTERVAL_MS,
  SHELL_SOFT_RECOVER_WAIT_MS,
  PACKAGE_VERSION,
} from './config.js';

export {
  formatCommandResult,
  stripTerminalNoise,
  formatBytes,
} from './util.js';

export {
  normalizeRemotePath,
  joinRemotePath,
} from './remote-path.js';

export {
  detectLineEnding,
  convertLineEndings,
  applyExactEdit,
  formatReadOutput,
} from './file-edit.js';

export {
  sanitizeCommand,
  escapeCommandForShell,
  shellSingleQuote,
  basenameGlobPattern,
  buildRemoteGlobCommand,
  buildRemoteGrepCommand,
  formatGlobResult,
  formatGrepResult,
  detectInteractiveCommand,
  detectInteractivePrompt,
  buildShellNonInteractiveInit,
  buildTrackedCommand,
} from './command.js';

export {
  assertLocalPathAllowed,
  measureLocalTree,
  defaultLocalAllowPrefixes,
} from './local-path.js';

export {
  PersistentSession,
  activeSessions,
  getOrCreateSession,
  disposeAllSessions,
  softRecoverOutcome,
  shouldPingBeforeExec,
  buildRsyncUploadArgs,
  buildTransferTooLargeMessage,
} from './session.js';

export { execSshCommand };

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  installProcessHandlers();
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('info', 'SSH MCP Server running on stdio', {
    version: PACKAGE_VERSION,
    sessionTtlMs: DEFAULT_SESSION_TTL_MS,
    commandTimeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    keepaliveIntervalMs: DEFAULT_KEEPALIVE_INTERVAL_MS,
    maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
  });
}

if (process.env.SSH_MCP_DISABLE_MAIN !== '1') {
  main().catch((error) => {
    console.error('Fatal error in main():', error);
    process.exit(1);
  });
}
