import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createKybServices } from '../src/index.js';
import { createKybMcpServer } from '../src/mcp/server.js';

describe('MCP Server tools (validate_eu_vat, screen_sanctions, lookup_gleif_lei)', () => {
  let services;
  let mcpServer;
  let client;

  before(async () => {
    const mockFetch = async (url) => {
      if (String(url).includes('vies/rest-api')) {
        return new Response(
          JSON.stringify({ isValid: true, name: 'MCP TEST GMBH', address: 'MUNICH' }),
          { status: 200 },
        );
      }
      if (String(url).includes('api.gleif.org')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 'HWUPKR0MPOU8FGXBT394',
              attributes: {
                lei: 'HWUPKR0MPOU8FGXBT394',
                entity: { legalName: { name: 'Apple Inc.' }, status: 'ACTIVE', jurisdiction: 'US-CA' },
                registration: { status: 'ISSUED' },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    services = createKybServices({ inMemory: true, fetchFn: mockFetch });
    const created = createKybMcpServer({ services });
    mcpServer = created.server;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  after(async () => {
    await client.close();
    await mcpServer.close();
    services.close();
  });

  it('lists all 3 KYB compliance tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['lookup_gleif_lei', 'screen_sanctions', 'validate_eu_vat']);
  });

  it('executes validate_eu_vat tool', async () => {
    const res = await client.callTool({
      name: 'validate_eu_vat',
      arguments: { vat: 'DE811569869' },
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.name, 'MCP TEST GMBH');
  });

  it('executes screen_sanctions tool', async () => {
    const res = await client.callTool({
      name: 'screen_sanctions',
      arguments: { name: 'KOMID', country: 'KP' },
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.hit, true);
    assert.equal(parsed.matches[0].provenance.list, 'UN_SC');
  });

  it('executes lookup_gleif_lei tool', async () => {
    const res = await client.callTool({
      name: 'lookup_gleif_lei',
      arguments: { lei: 'HWUPKR0MPOU8FGXBT394' },
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.found, true);
    assert.equal(parsed.entity.legalName, 'Apple Inc.');
  });
});
