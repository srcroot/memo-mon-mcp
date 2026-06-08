import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import * as queue from './queue.js';

export interface McpOptions {
  sessionId: string;
  drain: boolean;
}

export async function startMcpServer(opts: McpOptions): Promise<void> {
  const { sessionId, drain } = opts;

  const server = new Server(
    {
      name: 'memo-mon-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'check_system_notifications',
        description:
          'Check for unread system resource notifications (memory pressure, disk full, docker bloat). ' +
          'Call this at the START of every turn to surface any pending alerts to the user. ' +
          'Returns any unread notifications, including suggested actions like running /compact. ' +
          'After returning, notifications are marked as delivered to this session.',
        inputSchema: {
          type: 'object',
          properties: {
            drain: {
              type: 'boolean',
              description: 'If true (default), mark notifications as delivered to this session. If false, just peek.',
              default: true,
            },
          },
        },
      },
      {
        name: 'get_system_status',
        description:
          'Get the current host resource snapshot: memory %, disk %, docker reclaimable, load average, ' +
          'and any active cleanup actions. Useful before long-running operations.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    if (request.params.name === 'check_system_notifications') {
      const drainArg = (request.params.arguments as { drain?: boolean } | undefined)?.drain ?? drain;
      const list = drainArg ? queue.drain(sessionId) : queue.pending(sessionId);

      if (list.length === 0) {
        return { content: [{ type: 'text', text: 'No system notifications.' }] };
      }

      const text = list
        .map((n) => {
          const lines = [
            `[${n.level.toUpperCase()}] ${n.title}`,
            `  ${n.body.replace(/\n/g, '\n  ')}`,
          ];
          if (n.actions.length > 0) {
            lines.push(`  actions taken: ${n.actions.join(', ')}`);
          }
          if (n.suggestions.length > 0) {
            lines.push(`  suggestions: ${n.suggestions.map((s) => `→ ${s}`).join('\n             ')}`);
          }
          return lines.join('\n');
        })
        .join('\n\n---\n\n');

      return {
        content: [
          {
            type: 'text',
            text: `SYSTEM NOTIFICATIONS (${list.length} unread):\n\n${text}\n\n` +
              `→ Please relay these to the user and consider acting on the suggestions.`,
          },
        ],
      };
    }

    if (request.params.name === 'get_system_status') {
      const fs = await import('node:fs');
      const { execSync } = await import('node:child_process');
      let memInfo = '';
      let diskInfo = '';
      try {
        memInfo = execSync('free -h', { encoding: 'utf-8' });
      } catch {}
      try {
        diskInfo = execSync('df -h / /tmp 2>/dev/null | head -5', { encoding: 'utf-8' });
      } catch {}
      let dockerInfo = '';
      try {
        dockerInfo = execSync('docker system df 2>/dev/null', { encoding: 'utf-8' });
      } catch {}
      return {
        content: [
          {
            type: 'text',
            text: `MEMORY:\n${memInfo}\n\nDISK:\n${diskInfo}\n\nDOCKER:\n${dockerInfo || '(docker not available)'}`,
          },
        ],
      };
    }

    return {
      content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }],
      isError: true,
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
