#!/usr/bin/env node
// stdio MCP server over the local enterprise-architecture snapshot. Never write to stdout here: it is the protocol channel.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Store } from './store.js';
import { sync } from './sync.js';

const INSTRUCTIONS = `Local, read-only snapshot of the organization's enterprise architecture, joined from three exports published by Azure DevOps pipelines (which ones is local configuration; ea_overview.snapshot shows the runs used):
- Portfolio inventory (the hub): products (PRODUCT-xxxxxx) and their containers (CONTAINER-xxxxxx) with tier, lifecycle status, owners, C/I/A levels, self-assessed scores and a security checklist (mfa_enabled, traffic_encrypted, authentication, authorization, peer_review, static_code_tool...), code_repository, pipeline_url, deployments per environment, capabilities and data entities.
- Structurizr (C4 model): the explicit relationships between people, systems, containers and components (label + protocol), the deployment topology per environment (including infrastructure nodes such as firewalls, proxies and DB users), per-system documentation and workspace ADRs. Each Structurizr element names its portfolio row number in a property, so systems/containers are merged into the products/containers above.
- TurboEA (EA repository): cards (TEA-<uuid>, kind turboea:<Type>) for applications, interfaces, data objects, IT components, capabilities, processes, organizations, providers, initiatives, and their relations. A product's TurboEA card is linked (turboeaCard) and its businessCriticality, hostingType, timeModel, lifecycle and application owners are copied onto the product.
- Azure DevOps repos (REPO-<guid>): every git repo of the organization; containers link to the repo of their code_repository (repoPath for a monorepo subfolder); repo.mapped says whether any container points at it.
How to work: start with ea_search (or ea_find_repo for a repo, URL or DevOps project), read with ea_get, follow interconnections with ea_relations, filter the whole portfolio with ea_list (ea_overview lists every field and its values per kind), read docs/ADRs with ea_docs. Bridge to appsec-scout: when the appsec-scout MCP server (live alerts, local findings, SBOMs: find-advisory-impact, find-package-usage, get-sbom, list-sbom-components, list-security-containers) is also connected, its AzDO containers' url is the repo web URL and its AzDO systems' url is the DevOps project URL. Pass those to ea_find_repo (urls for a batch) to add architecture context to vulnerabilities: owning product, tier, business criticality, C/I/A, owners, then ea_relations for who depends on the affected product (blast radius). Containers from other sources (AppScan, Detectify) have no repo URL: match them by name with ea_search.
Always say how old the snapshot is when it matters (ea_overview.snapshot). Scores and checklists are self-assessed and many fields are sparse: report missing values as unknown, not as false. Owner fields hold work email addresses: quote them only when the question is about ownership.`;

let store = null;
const getStore = () => (store ??= Store.load());

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.message }] });
const handler = (fn) => async (args) => {
  try {
    return ok(await fn(args));
  } catch (e) {
    return fail(e);
  }
};
const readOnly = { readOnlyHint: true, openWorldHint: false };

const server = new McpServer({ name: 'ea', version: '0.1.0' }, { instructions: INSTRUCTIONS });

server.registerTool(
  'ea_overview',
  {
    title: 'Snapshot overview',
    description: 'When and from which pipeline runs the snapshot was taken, entity/relation/doc counts, every field per entity kind with how often it is filled, and the value distribution of low-cardinality fields (use it to build ea_list filters).',
    inputSchema: {},
    annotations: readOnly,
  },
  handler(() => getStore().overview()),
);

server.registerTool(
  'ea_search',
  {
    title: 'Search entities',
    description: 'Find products, containers, components, repos, technologies, TurboEA cards, people, processes by name, id, alias or description words. Returns short summaries with ids.',
    inputSchema: {
      query: z.string().min(1).describe('Name, id or words to look for'),
      kind: z.string().optional().describe('Restrict to one kind: product, container, component, repo, technology, process, person, infrastructure, turboea (any card), or turboea:<Type> e.g. turboea:Application'),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: readOnly,
  },
  handler((a) => getStore().search(a)),
);

server.registerTool(
  'ea_get',
  {
    title: 'Get an entity',
    description: 'Every field of one entity, with linked entities (product, containers, components, repo, TurboEA card, technology) resolved to summaries, relation counts and the list of its documents.',
    inputSchema: { id: z.string().min(1).describe('Entity id, or an exact name') },
    annotations: readOnly,
  },
  handler((a) => getStore().get(a)),
);

server.registerTool(
  'ea_relations',
  {
    title: 'Interconnections',
    description: 'Who an entity talks to and who talks to it: relationship edges with label, protocol/technology and environment, plus counterparts grouped (by product when rolled up). For a product, rollup includes its containers and components. depth>1 walks the graph further.',
    inputSchema: {
      id: z.string().min(1),
      direction: z.enum(['out', 'in', 'both']).optional().describe('out = what it depends on, in = what depends on it'),
      depth: z.number().int().min(1).max(4).optional(),
      rollup: z.boolean().optional().describe('Group containers/components under their product (default true)'),
      source: z.enum(['all', 'structurizr', 'turboea']).optional().describe('structurizr = technical C4 relationships, turboea = EA relations (app to data object, interface, capability, provider...)'),
      limit: z.number().int().min(1).max(2000).optional().describe('Max edges returned (default 200)'),
    },
    annotations: readOnly,
  },
  handler((a) => getStore().relationsOf(a)),
);

server.registerTool(
  'ea_find_repo',
  {
    title: 'Map Azure DevOps repos to architecture',
    description: 'Look up Azure DevOps repositories by URL, "project/repo", repo name or project name and return the containers (and their products) built from each, plus products declaring that DevOps project. Pass urls instead of query to map many appsec-scout container/system URLs at once: each comes back with its architecture containers and their product tier, criticality and C/I/A levels.',
    inputSchema: {
      query: z.string().min(1).optional().describe('Repo or project URL, "project/repo", repo name or project name'),
      urls: z.array(z.string().min(1)).max(500).optional().describe('Batch of AzDO repo or project URLs, e.g. the url of each appsec-scout container'),
      limit: z.number().int().min(1).max(500).optional(),
    },
    annotations: readOnly,
  },
  handler((a) => getStore().findRepo(a)),
);

server.registerTool(
  'ea_list',
  {
    title: 'Filter the portfolio',
    description: 'List entities of a kind matching field filters. Filter values: exact (case-insensitive), "~text" substring, "*" present, "!" missing, ">n" "<n" ">=n" "<=n" numeric, or an array of alternatives. Example: kind=product, where={tier:"1", businessCriticality:["missionCritical","businessCritical"]}. Use ea_overview for field names and values.',
    inputSchema: {
      kind: z.string().optional(),
      where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))])).optional(),
      fields: z.array(z.string()).optional().describe('Extra fields to include in each item'),
      sortBy: z.string().optional(),
      descending: z.boolean().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      offset: z.number().int().min(0).optional(),
    },
    annotations: readOnly,
  },
  handler((a) => getStore().list({ ...a, where: Object.fromEntries(Object.entries(a.where ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : String(v)])) })),
);

server.registerTool(
  'ea_docs',
  {
    title: 'Architecture documentation',
    description: 'Structurizr system/container documentation, workspace docs and ADRs, TurboEA ADRs and architecture principles. With query: ranked matches with snippets. With id: the full document. With owner (entity id or name): that entity\'s documents.',
    inputSchema: {
      query: z.string().optional(),
      id: z.string().optional(),
      owner: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: readOnly,
  },
  handler((a) => getStore().docSearch(a)),
);

server.registerTool(
  'ea_refresh',
  {
    title: 'Refresh the snapshot',
    description: 'Download the newest successful runs of the three export pipelines from Azure DevOps (needs a signed-in Azure CLI) and rebuild the local snapshot. Only read access to Azure DevOps is used.',
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler(async () => {
    const model = await sync({ log: (m) => console.error(m) });
    store = new Store(model);
    return { refreshed: true, snapshot: model.meta };
  }),
);

await server.connect(new StdioServerTransport());
