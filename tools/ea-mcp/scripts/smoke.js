// Starts the server over stdio like an MCP client would and exercises every read tool.
// Inputs are picked from the local snapshot, so nothing organization-specific is written here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { modelPath } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!fs.existsSync(modelPath())) {
  console.error(`No snapshot at ${modelPath()}: run "npm run sync" first.`);
  process.exit(1);
}

// ---- pick fixtures from the snapshot ---------------------------------------------------------
const model = JSON.parse(fs.readFileSync(modelPath(), 'utf8'));
const all = Object.values(model.entities);
const degree = new Map();
for (const r of model.relations) for (const id of [r.from, r.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
const productDegree = (p) => [p.id, ...(p.containers ?? [])].reduce((n, id) => n + (degree.get(id) ?? 0), 0);
const repoContainer = all.find((e) => e.kind === 'container' && e.repo && e.product && model.entities[e.product]);
const product = model.entities[repoContainer.product];
const mostUsed = all.filter((e) => e.kind === 'product').sort((a, b) => productDegree(b) - productDegree(a))[0];
const repo = model.entities[repoContainer.repo];
const projectUrl = repo.webUrl.slice(0, repo.webUrl.indexOf('/_git/'));
const unknownUrl = `${projectUrl}/_git/no-such-repository-${Date.now()}`;
const subfolderContainer = all.find((e) => e.kind === 'container' && e.repoPath);
const docWord = model.docs.find((d) => d.title && d.content)?.title.split(/[\s._-]+/).find((w) => w.length > 3) ?? 'architecture';

// ---- exercise the server ---------------------------------------------------------------------
const client = new Client({ name: 'smoke', version: '0.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src', 'server.js')], stderr: 'inherit' }));
console.log('tools:', (await client.listTools()).tools.map((t) => t.name).join(', '));

let failures = 0;
async function call(name, args, show = (r) => r, { expectError = false } = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  if (!!res.isError !== expectError) {
    failures++;
    console.log(`\n✗ ${name} ${JSON.stringify(args)}\n  ${expectError ? 'expected an error, got a result' : text}`);
    return null;
  }
  console.log(`\n✓ ${name} ${JSON.stringify(args)}${expectError ? ' (error as expected)' : ''}`);
  if (expectError) return null;
  const value = JSON.parse(text);
  console.log(` ${JSON.stringify(show(value)).slice(0, 600)}`);
  return value;
}

await call('ea_overview', {}, (r) => ({ entityCounts: r.entityCounts, relationCounts: r.relationCounts, docCounts: r.docCounts }));
const s = await call('ea_search', { query: product.name }, (r) => ({ total: r.total, first: r.results[0]?.id }));
if (s && !s.results.some((x) => x.id === product.id)) failures++;
await call('ea_get', { id: product.id }, (r) => ({ id: r.id, containers: r.containers.length, relationCounts: r.relationCountsIncludingContainers, docs: r.docs?.length ?? 0 }));
await call('ea_relations', { id: mostUsed.id, direction: 'in' }, (r) => ({ counterparts: r.counterparts.length, totalEdges: r.totalEdges }));
await call('ea_relations', { id: product.id, direction: 'both', depth: 2 }, (r) => ({ counterparts: r.counterparts.length, totalEdges: r.totalEdges }));
await call('ea_find_repo', { query: repo.project }, (r) => ({ repos: r.total, withContainers: r.repos.filter((x) => x.containers.length).length }));
if (subfolderContainer) await call('ea_find_repo', { query: subfolderContainer.code_repository }, (r) => r.repos.map((x) => x.containers.length));
const mapped = await call('ea_find_repo', { urls: [repo.webUrl, projectUrl, unknownUrl] }, (r) => r.results.map((x) => x.status));
if (mapped && (mapped.results[0].status !== 'mapped' || mapped.results[2].status !== 'no such repository in the snapshot')) failures++;
await call('ea_list', { kind: 'product', where: { tier: '1' }, sortBy: 'name' }, (r) => ({ total: r.total }));
await call('ea_list', { kind: 'container', where: { authentication: '!', type: ['service', 'application', 'ui_element'] } }, (r) => ({ total: r.total }));
await call('ea_list', { kind: 'repo', where: { mapped: 'false', isEmpty: 'false', isDisabled: 'false' } }, (r) => ({ unmappedNonEmptyRepos: r.total }));
await call('ea_docs', { query: docWord }, (r) => ({ total: r.total }));
await call('ea_docs', { owner: 'WORKSPACE' }, (r) => ({ workspaceDocs: r.total }));
await call('ea_get', { id: 'definitely-not-an-entity' }, undefined, { expectError: true });

await client.close();
console.log(failures ? `\n${failures} unexpected failure(s)` : '\nall calls answered as expected');
process.exitCode = failures ? 1 : 0;
