'use strict';

const VALID_RISKS = new Set(['low', 'medium', 'high']);

/**
 * Creates a risk-tiered tool and MCP registry.
 * @returns {{
 *   register: (tool: object) => object,
 *   registerMcpTools: (serverName: string, tools: object[]) => object[],
 *   get: (name: string) => object | undefined,
 *   list: () => object[],
 *   describeForPrompt: () => string,
 * }}
 */
function createToolRegistry() {
  const registry = new Map();

  function register(tool) {
    if (!tool || typeof tool !== 'object') {
      throw new Error('Tool definition must be an object');
    }
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (!name) {
      throw new Error('Tool definition requires a non-empty name');
    }
    const execute =
      typeof tool.execute === 'function'
        ? tool.execute
        : typeof tool.handler === 'function'
          ? tool.handler
          : null;
    if (!execute) {
      throw new Error(`Tool "${name}" requires an execute function`);
    }

    const risk = VALID_RISKS.has(tool.risk) ? tool.risk : 'medium';
    const schema = tool.schema || tool.parameters || tool.inputSchema || {};
    const entry = {
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      risk,
      schema: schema && typeof schema === 'object' ? schema : {},
      mcpServer: typeof tool.mcpServer === 'string' && tool.mcpServer.trim() ? tool.mcpServer.trim() : null,
      execute,
    };

    registry.set(name, entry);
    return entry;
  }

  function registerMcpTools(serverName, tools) {
    const server = typeof serverName === 'string' ? serverName.trim() : '';
    if (!server) {
      throw new Error('registerMcpTools requires a non-empty serverName');
    }
    if (!Array.isArray(tools)) {
      throw new Error('registerMcpTools requires an array of tools');
    }

    const registered = [];
    for (const tool of tools) {
      if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) {
        continue;
      }
      const rawName = tool.name.trim();
      const scopedName = rawName.startsWith(`${server}:`) ? rawName : `${server}:${rawName}`;
      registered.push(
        register({
          ...tool,
          name: scopedName,
          mcpServer: server,
          schema: tool.inputSchema || tool.parameters || tool.schema || {},
        })
      );
    }
    return registered;
  }

  function get(name) {
    if (typeof name !== 'string') return undefined;
    return registry.get(name);
  }

  function list() {
    return Array.from(registry.values());
  }

  function describeForPrompt() {
    if (registry.size === 0) {
      return 'No tools registered.';
    }
    return list()
      .map((t) => {
        const mcpTag = t.mcpServer ? ` (mcp:${t.mcpServer})` : '';
        const desc = t.description || 'No description';
        const params = Object.keys(t.schema).length > 0 ? ` | params: ${JSON.stringify(t.schema)}` : '';
        return `- ${t.name} [risk:${t.risk}]${mcpTag}: ${desc}${params}`;
      })
      .join('\n');
  }

  return {
    register,
    registerMcpTools,
    get,
    list,
    describeForPrompt,
  };
}

module.exports = {
  createToolRegistry,
};
