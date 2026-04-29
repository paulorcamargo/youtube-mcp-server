// Declaração manual para permitir importação de McpServer
// Corrige erro de tipagem do SDK MCP

declare module '@modelcontextprotocol/sdk/dist/esm/server/mcp.js' {
  import type { Server, ServerOptions } from '@modelcontextprotocol/sdk/dist/esm/server/index.js';
  export class McpServer {
    constructor(serverInfo: any, options?: ServerOptions);
    server: Server;
    // ...adicione mais membros conforme necessário
  }
}
