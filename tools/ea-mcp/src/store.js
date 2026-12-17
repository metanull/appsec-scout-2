import fs from 'node:fs';
import { modelPath } from './config.js';
import { parseRepoUrl } from './model.js';

const REF_FIELDS = ['product', 'container', 'repo', 'technology', 'turboeaCard', 'parent'];
const REF_LIST_FIELDS = ['containers', 'components', 'products'];
const VOCAB_KINDS = ['product', 'container', 'repo', 'technology', 'turboea:Application', 'turboea:ITComponent', 'turboea:Interface', 'turboea:DataObject'];
const lc = (v) => String(v ?? '').toLowerCase();

export class Store {
  static load() {
    const file = modelPath();
    if (!fs.existsSync(file)) {
      throw new Error(`No snapshot at ${file} yet. Run "npm run sync" in the ea-mcp folder, or call the ea_refresh tool.`);
    }
    return new Store(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  constructor(model) {
    this.meta = model.meta;
    this.entities = model.entities;
    this.relations = model.relations;
    this.docs = model.docs;
    this.out = new Map();
    this.in = new Map();
    for (const r of this.relations) {
      if (!this.out.has(r.from)) this.out.set(r.from, []);
      if (!this.in.has(r.to)) this.in.set(r.to, []);
      this.out.get(r.from).push(r);
      this.in.get(r.to).push(r);
    }
    this.docsById = new Map(this.docs.map((d) => [d.id, d]));
    this.docsByOwner = new Map();
    for (const d of this.docs) {
      if (!this.docsByOwner.has(d.owner)) this.docsByOwner.set(d.owner, []);
      this.docsByOwner.get(d.owner).push(d);
    }
  }

  ref(id) {
    const e = this.entities[id];
    return e ? { id, kind: e.kind, name: e.name } : { id, missing: true };
  }

  /** The product an entity rolls up to (itself for a product). */
  productOf(id) {
    const e = this.entities[id];
    if (!e) return null;
    if (e.kind === 'product') return id;
    if (e.kind === 'container' || e.kind === 'component') return e.product ?? null;
    return null;
  }

  summary(e) {
    const s = { id: e.id, kind: e.kind, name: e.name };
    const pick = (...keys) => {
      for (const k of keys) if (e[k] !== undefined && e[k] !== null && e[k] !== '') s[k] = e[k];
    };
    switch (e.kind) {
      case 'product':
        pick('domain', 'group', 'tier', 'status', 'businessCriticality', 'hostingType', 'timeModel');
        s.containers = e.containers?.length ?? 0;
        break;
      case 'container':
        pick('type', 'technology_name', 'structurizrTechnology', 'service_model', 'repoPath');
        if (e.product) s.product = this.ref(e.product).name;
        if (e.repo) s.repo = `${this.entities[e.repo].project}/${this.entities[e.repo].name}`;
        break;
      case 'component':
        pick('technology');
        if (e.container) s.container = this.ref(e.container).name;
        break;
      case 'repo':
        pick('project', 'mapped', 'isEmpty', 'isDisabled');
        break;
      case 'technology':
        pick('status', 'supported_version');
        break;
      case 'process':
        pick('business_area', 'folder_path');
        break;
      case 'infrastructure':
      case 'deployment-node':
        pick('technology', 'environment', 'path');
        break;
      case 'person':
        pick('description');
        break;
      default:
        pick('subtype', 'status', 'businessCriticality', 'parentPath');
        if (e.products) s.products = e.products.map((p) => this.ref(p).name);
    }
    return s;
  }

  expand(e) {
    const x = { ...e };
    for (const k of REF_FIELDS) if (typeof x[k] === 'string' && this.entities[x[k]]) x[k] = this.ref(x[k]);
    for (const k of REF_LIST_FIELDS) if (Array.isArray(x[k])) x[k] = x[k].map((id) => (this.entities[id] ? this.summary(this.entities[id]) : id));
    return x;
  }

  resolveId(idOrName) {
    if (this.entities[idOrName]) return idOrName;
    const q = lc(idOrName);
    const hits = Object.values(this.entities).filter((e) => lc(e.name) === q);
    if (hits.length === 1) return hits[0].id;
    const preferred = hits.filter((e) => e.kind === 'product');
    if (preferred.length === 1) return preferred[0].id;
    if (hits.length > 1) throw new Error(`"${idOrName}" matches ${hits.length} entities: ${hits.slice(0, 10).map((h) => `${h.id} (${h.kind})`).join(', ')}. Pass an id.`);
    throw new Error(`No entity with id or exact name "${idOrName}". Use ea_search.`);
  }

  // ---- tools -----------------------------------------------------------------------------------

  overview() {
    const counts = {};
    const fields = {};
    const vocab = {};
    for (const e of Object.values(this.entities)) {
      counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      const f = (fields[e.kind] ??= {});
      for (const [k, v] of Object.entries(e)) {
        if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
        f[k] = (f[k] ?? 0) + 1;
        if (VOCAB_KINDS.includes(e.kind) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
          const vk = ((vocab[e.kind] ??= {})[k] ??= {});
          vk[v] = (vk[v] ?? 0) + 1;
        }
      }
    }
    for (const kind of Object.keys(vocab)) {
      for (const [k, values] of Object.entries(vocab[kind])) {
        if (Object.keys(values).length > 15) delete vocab[kind][k];
      }
    }
    const relationCounts = {};
    for (const r of this.relations) relationCounts[r.source] = (relationCounts[r.source] ?? 0) + 1;
    const docCounts = {};
    for (const d of this.docs) docCounts[d.kind] = (docCounts[d.kind] ?? 0) + 1;
    return { snapshot: this.meta, entityCounts: counts, relationCounts, docCounts, fieldsByKind: fields, valuesByKind: vocab };
  }

  search({ query, kind, limit = 20 }) {
    const q = lc(query).trim();
    const tokens = q.split(/\s+/).filter(Boolean);
    const hits = [];
    for (const e of Object.values(this.entities)) {
      if (kind && e.kind !== kind && !(kind === 'turboea' && e.kind.startsWith('turboea:'))) continue;
      const name = lc(e.name);
      const keys = [e.id, e.alias, e.externalId, e.structurizrDslId].map(lc);
      const body = [e.description, e.structurizrDescription, e.project, e.technology_name, e.structurizrTechnology, e.domain, e.group, e.parentPath].map(lc).join(' ');
      let score = 0;
      if (name === q || keys.includes(q)) score = 100;
      else if (name.startsWith(q)) score = 60;
      else if (name.includes(q)) score = 45;
      else if (tokens.every((t) => name.includes(t))) score = 30;
      else if (tokens.every((t) => name.includes(t) || body.includes(t) || keys.some((k) => k.includes(t)))) score = 10;
      if (!score) continue;
      if (e.kind === 'product') score += 6;
      else if (e.kind === 'container' || e.kind === 'turboea:Application') score += 3;
      hits.push([score, e]);
    }
    hits.sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name));
    return { total: hits.length, results: hits.slice(0, limit).map(([, e]) => this.summary(e)) };
  }

  get({ id }) {
    const rid = this.resolveId(id);
    const e = this.expand(this.entities[rid]);
    const count = (list) => {
      const c = {};
      for (const r of list ?? []) c[r.source] = (c[r.source] ?? 0) + 1;
      return c;
    };
    e.relationCounts = { outgoing: count(this.out.get(rid)), incoming: count(this.in.get(rid)) };
    const raw = this.entities[rid];
    if (raw.kind === 'product') {
      const members = (raw.containers ?? []).flatMap((c) => [c, ...(this.entities[c]?.components ?? [])]);
      e.relationCountsIncludingContainers = {
        outgoing: count([...(this.out.get(rid) ?? []), ...members.flatMap((m) => this.out.get(m) ?? [])]),
        incoming: count([...(this.in.get(rid) ?? []), ...members.flatMap((m) => this.in.get(m) ?? [])]),
      };
    }
    const docs = this.docsByOwner.get(rid) ?? [];
    if (docs.length) e.docs = docs.map((d) => ({ id: d.id, kind: d.kind, title: d.title, length: d.content?.length ?? 0 }));
    return e;
  }

  relationsOf({ id, direction = 'both', depth = 1, rollup = true, source = 'all', limit = 200 }) {
    const rid = this.resolveId(id);
    const start = this.entities[rid];
    const members = (nodeId) => {
      const e = this.entities[nodeId];
      if (!rollup || !e || e.kind !== 'product') return [nodeId];
      const out = [nodeId];
      for (const c of e.containers ?? []) {
        out.push(c);
        out.push(...(this.entities[c]?.components ?? []));
      }
      return out;
    };
    const keep = (r) => source === 'all' || r.source === source;

    const edges = [];
    const counterparts = new Map();
    const seen = new Set([rid]);
    let frontier = [rid];
    for (let level = 1; level <= depth && frontier.length; level++) {
      const next = [];
      for (const node of frontier) {
        const mset = new Set(members(node));
        for (const m of mset) {
          const add = (r, dir) => {
            const other = dir === 'out' ? r.to : r.from;
            if (mset.has(other)) return; // internal to the product
            const otherKey = rollup ? (this.productOf(other) ?? other) : other;
            const edge = {
              level,
              direction: dir,
              from: this.ref(r.from),
              to: this.ref(r.to),
              label: r.label,
              technology: r.technology,
              environment: r.environment,
              source: r.source,
            };
            if (rollup && otherKey !== other) edge.counterpartProduct = this.ref(otherKey).name;
            edges.push(edge);
            if (level === 1) {
              const c = counterparts.get(otherKey) ?? { ...this.ref(otherKey), directions: new Set(), technologies: new Set(), count: 0 };
              c.directions.add(dir);
              if (r.technology) c.technologies.add(r.technology);
              c.count++;
              counterparts.set(otherKey, c);
            }
            if (!seen.has(otherKey)) {
              seen.add(otherKey);
              next.push(otherKey);
            }
          };
          if (direction !== 'in') for (const r of this.out.get(m) ?? []) if (keep(r)) add(r, 'out');
          if (direction !== 'out') for (const r of this.in.get(m) ?? []) if (keep(r)) add(r, 'in');
        }
      }
      frontier = next;
    }
    return {
      entity: this.summary(start),
      rolledUp: rollup && start.kind === 'product',
      counterparts: [...counterparts.values()]
        .map((c) => ({ ...c, directions: [...c.directions], technologies: [...c.technologies] }))
        .sort((a, b) => b.count - a.count),
      totalEdges: edges.length,
      edges: edges.slice(0, limit),
      truncated: edges.length > limit,
    };
  }

  /** Repos for one AzDO URL: a repo URL (appsec-scout container url) or a project URL (appsec-scout system url). */
  reposForUrl(url) {
    const repos = Object.values(this.entities).filter((e) => e.kind === 'repo');
    const parsed = parseRepoUrl(url);
    if (parsed) return repos.filter((r) => lc(r.name) === lc(parsed.repo) && (!parsed.project || lc(r.project) === lc(parsed.project)));
    try {
      const project = decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean)[1];
      return project ? repos.filter((r) => lc(r.project) === lc(project)) : [];
    } catch {
      return [];
    }
  }

  /** Batch form for appsec-scout results: each URL with the containers and products built from it. */
  mapUrls(urls) {
    const productInfo = (id) => {
      const p = id ? this.entities[id] : null;
      if (!p) return null;
      const s = { id: p.id, name: p.name };
      for (const k of ['tier', 'status', 'businessCriticality', 'hostingType', 'timeModel', 'confidentiality_level', 'integrity_level', 'availability_level']) if (p[k] !== undefined) s[k] = p[k];
      return s;
    };
    return {
      total: urls.length,
      results: urls.map((url) => {
        const repos = this.reposForUrl(url);
        const containers = repos.flatMap((r) =>
          r.containers.map((cid) => {
            const c = this.entities[cid];
            return { id: cid, name: c.name, type: c.type, repo: `${r.project}/${r.name}`, repoPath: c.repoPath, product: productInfo(c.product) };
          }),
        );
        const status = !repos.length ? 'no such repository in the snapshot' : containers.length ? 'mapped' : 'repository not described in the architecture';
        return { url, status, repos: repos.length, containers };
      }),
    };
  }

  findRepo({ query, urls, limit = 50 }) {
    if (urls?.length) return this.mapUrls(urls);
    if (!query) throw new Error('Pass query or urls.');
    const q = lc(query).trim();
    const repos = Object.values(this.entities).filter((e) => e.kind === 'repo');
    let matches;
    if (q.startsWith('http')) {
      matches = this.reposForUrl(query);
    } else if (q.includes('/')) {
      const [p, n] = q.split('/', 2);
      matches = repos.filter((r) => lc(r.project) === p && (!n || lc(r.name).includes(n)));
    } else {
      matches = repos.filter((r) => lc(r.name) === q);
      if (!matches.length) matches = repos.filter((r) => lc(r.project) === q);
      if (!matches.length) matches = repos.filter((r) => lc(r.name).includes(q) || lc(r.project).includes(q));
    }
    const projects = new Set(matches.map((r) => lc(r.project)));
    const productsByProject = Object.values(this.entities)
      .filter((e) => e.kind === 'product' && e.devops_project && projects.has(lc(decodeURIComponent(e.devops_project.split('/')[4] ?? ''))))
      .map((e) => this.summary(e));
    return {
      total: matches.length,
      repos: matches.slice(0, limit).map((r) => ({
        ...this.summary(r),
        webUrl: r.webUrl,
        defaultBranch: r.defaultBranch,
        containers: r.containers.map((cid) => {
          const c = this.entities[cid];
          const p = c.product ? this.entities[c.product] : null;
          return { id: cid, name: c.name, type: c.type, repoPath: c.repoPath, product: p ? this.summary(p) : null };
        }),
      })),
      productsDeclaringTheseDevOpsProjects: productsByProject,
    };
  }

  list({ kind, where = {}, fields, sortBy, descending = false, limit = 50, offset = 0 }) {
    const tests = Object.entries(where).map(([field, cond]) => (e) => matches(e[field], cond));
    let items = Object.values(this.entities).filter((e) => (!kind || e.kind === kind) && tests.every((t) => t(e)));
    if (sortBy) {
      items.sort((a, b) => {
        const x = a[sortBy];
        const y = b[sortBy];
        const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''));
        return descending ? -c : c;
      });
    }
    const total = items.length;
    items = items.slice(offset, offset + limit).map((e) => {
      const s = this.summary(e);
      for (const f of fields ?? []) s[f] = REF_FIELDS.includes(f) && this.entities[e[f]] ? this.ref(e[f]).name : e[f];
      return s;
    });
    return { total, offset, items };
  }

  docSearch({ query, id, owner, limit = 15 }) {
    if (id) {
      const d = this.docsById.get(id);
      if (!d) throw new Error(`No document ${id}.`);
      const max = 40_000;
      return { ...d, owner: this.entities[d.owner] ? this.ref(d.owner) : d.owner, content: d.content?.slice(0, max), truncated: (d.content?.length ?? 0) > max };
    }
    let docs = this.docs;
    if (owner) docs = this.docsByOwner.get(this.docsByOwner.has(owner) || this.entities[owner] ? owner : this.resolveId(owner)) ?? [];
    const list = (d, extra = {}) => ({ id: d.id, kind: d.kind, title: d.title, owner: this.entities[d.owner] ? this.ref(d.owner).name : d.owner, status: d.status, ...extra });
    if (!query) return { total: docs.length, results: docs.slice(0, limit).map((d) => list(d)) };
    const tokens = lc(query).split(/\s+/).filter(Boolean);
    const hits = [];
    for (const d of docs) {
      const title = lc(d.title);
      const content = lc(d.content);
      if (!tokens.every((t) => title.includes(t) || content.includes(t))) continue;
      const score = tokens.filter((t) => title.includes(t)).length * 10 + tokens.reduce((n, t) => n + Math.min(content.split(t).length - 1, 5), 0);
      const at = Math.max(0, content.indexOf(tokens[0]) - 120);
      hits.push([score, d, d.content.slice(at, at + 360).replace(/\s+/g, ' ')]);
    }
    hits.sort((a, b) => b[0] - a[0]);
    return { total: hits.length, results: hits.slice(0, limit).map(([, d, snippet]) => list(d, { snippet })) };
  }
}

/**
 * Filter semantics for ea_list: "*" present, "!" missing, "~text" substring, ">n" "<n" ">=n" "<=n" numeric,
 * an array of values = any of them, anything else = case-insensitive equality (or membership when the field is a list).
 */
export function matches(value, cond) {
  if (Array.isArray(cond)) return cond.some((c) => matches(value, c));
  const present = !(value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length));
  if (cond === '*') return present;
  if (cond === '!') return !present;
  if (!present) return false;
  if (Array.isArray(value)) return value.some((v) => matches(typeof v === 'object' ? JSON.stringify(v) : v, cond));
  const c = String(cond);
  const m = c.match(/^(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)$/);
  if (m) {
    const n = Number(value);
    if (Number.isNaN(n)) return false;
    const k = Number(m[2]);
    return m[1] === '>' ? n > k : m[1] === '<' ? n < k : m[1] === '>=' ? n >= k : n <= k;
  }
  const v = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (c.startsWith('~')) return lc(v).includes(lc(c.slice(1)));
  return lc(v) === lc(c);
}
