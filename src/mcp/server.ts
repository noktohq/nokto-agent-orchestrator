#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './tools.js';

/** MCP stdio-server for orkestratoren. Verktøyene ligger i tools.ts. */
await createMcpServer().connect(new StdioServerTransport());
