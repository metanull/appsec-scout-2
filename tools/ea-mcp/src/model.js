// Joins the portfolio inventory tables, the Structurizr workspace, the TurboEA bundle and the AzDO repo list
// into one entity graph. Ids:
//   PRODUCT-000123 / CONTAINER-000456 / TECHNOLOGY-000026 / BP-...   portfolio inventory rows (a Structurizr element names its row number in the configured id property)
//   S-COMPONENT-<id> / S-PERSON-<id> / S-INFRA-<id> / S-NODE-<id>     Structurizr-only elements
//   TEA-<uuid>                                                        TurboEA cards
//   REPO-<guid>                                                       Azure DevOps git repositories

const DROP = new Set(['etag', 'partitionKey', 'timestamp']);
const clean = (row) => Object.fromEntries(Object.entries(row).filter(([k, v]) => !DROP.has(k) && v !== '' && v != null));
const num = (key) => parseInt(String(key).split('-').pop(), 10);
const json = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
const push = (obj, key, value) => (obj[key] ??= []).push(value);

export function parseRepoUrl(url) {
  try {
    const u = new URL(url);
    const parts = decodeURIComponent(u.pathname).split('/').filter(Boolean);
    const g = parts.indexOf('_git');
    if (g < 0 || !parts[g + 1]) return null;
    return { org: parts[0], project: g >= 2 ? parts[1] : null, repo: parts[g + 1], path: u.searchParams.get('path') };
  } catch {
    return null;
  }
}

export function buildModel({ portfolio, structurizr, tea, repos, meta, portfolioIdProperty }) {
  const entities = {};
  const relations = [];
  const docs = [];
  const add = (e) => {
    entities[e.id] = e;
    return e;
  };

  // ---- Azure DevOps repositories -------------------------------------------------------------
  const reposByName = new Map();
  for (const r of repos) {
    const e = add({
      id: `REPO-${r.id}`,
      kind: 'repo',
      name: r.name,
      project: r.project?.name,
      webUrl: r.webUrl,
      size: r.size,
      isDisabled: !!r.isDisabled,
      isEmpty: !r.size,
      defaultBranch: r.defaultBranch,
      containers: [],
    });
    const k = r.name.toLowerCase();
    if (!reposByName.has(k)) reposByName.set(k, []);
    reposByName.get(k).push(e);
  }
  const resolveRepo = (url) => {
    const p = parseRepoUrl(url);
    if (!p) return { status: 'not a git repository URL' };
    const candidates = (reposByName.get(p.repo.toLowerCase()) ?? []).filter(
      (r) => !p.project || r.project.toLowerCase() === p.project.toLowerCase(),
    );
    if (candidates.length === 1) return { status: 'resolved', repo: candidates[0].id, path: p.path ?? undefined };
    if (candidates.length > 1) return { status: 'ambiguous', candidates: candidates.map((c) => c.id) };
    return { status: 'repository not found in the organization' };
  };

  // ---- Portfolio inventory -------------------------------------------------------------------
  const productsByNum = new Map();
  const containersByNum = new Map();
  const technologies = new Map();

  for (const t of portfolio.technologies) {
    const e = add({ ...clean(t), id: t.rowKey, kind: 'technology', name: t.name });
    delete e.rowKey;
    technologies.set(t.rowKey, e);
  }

  for (const p of portfolio.products) {
    const e = add({ ...clean(p), id: p.rowKey, kind: 'product', containers: [], capabilities: [], dataEntities: [] });
    delete e.rowKey;
    productsByNum.set(num(p.rowKey), e);
  }

  for (const c of portfolio.containers) {
    const e = add({ ...clean(c), id: c.rowKey, kind: 'container', product: c.product_id, deployments: [], components: [] });
    delete e.rowKey;
    delete e.product_id;
    if (c.code_repository) {
      const r = resolveRepo(c.code_repository);
      e.repoResolution = r.status;
      if (r.repo) {
        e.repo = r.repo;
        if (r.path) e.repoPath = r.path;
        entities[r.repo].containers.push(e.id);
      }
    }
    if (c.technology_id && technologies.has(c.technology_id)) e.technology = c.technology_id;
    entities[c.product_id]?.containers.push(e.id);
    containersByNum.set(num(c.rowKey), e);
  }

  for (const pc of portfolio.productcapabilities) entities[pc.product_id]?.capabilities.push(pc.capability_name);
  for (const pe of portfolio.productentities) {
    entities[pe.product_id]?.dataEntities.push({ type: pe.product_entity_type, name: pe.entity_name, url: pe.entity_url || undefined });
  }
  for (const d of portfolio.containerdeployments) {
    entities[d.container_id]?.deployments.push({ environment: d.environment, node: d.deployment_node, technology: d.deployment_node_technology || undefined });
  }
  for (const b of portfolio.businessprocesses) {
    const e = add({ ...clean(b), id: `BP-${b.rowKey}`, kind: 'process', name: b.name });
    delete e.rowKey;
  }

  // ---- Structurizr -----------------------------------------------------------------------------
  const sid = new Map(); // structurizr element id -> entity id
  const addDocs = (owner, documentation, kind) => {
    for (const [i, s] of (documentation?.sections ?? []).entries()) {
      docs.push({ id: `DOC-${owner}-${i}`, kind, owner, title: s.title || s.filename || `Section ${i + 1}`, content: s.content });
    }
    for (const d of documentation?.decisions ?? []) {
      docs.push({ id: `ADR-${owner}-${d.id}`, kind: 'adr', owner, title: d.title, status: d.status, date: d.date, content: d.content });
    }
  };
  const props = (el) => {
    const { 'structurizr.dsl.identifier': dslId, [portfolioIdProperty]: _portfolioId, ...rest } = el.properties ?? {};
    return { dslId, extra: Object.keys(rest).length ? rest : undefined };
  };

  for (const sys of structurizr.model.softwareSystems ?? []) {
    const { dslId } = props(sys);
    let e = productsByNum.get(Number(sys.properties?.[portfolioIdProperty]));
    if (!e) e = add({ id: `S-SYSTEM-${sys.id}`, kind: 'product', name: sys.name, description: sys.description, containers: [], structurizrOnly: true });
    Object.assign(e, { structurizrId: sys.id, structurizrDslId: dslId, group: sys.group, tags: sys.tags, structurizrDescription: sys.description, location: sys.location });
    sid.set(sys.id, e.id);
    addDocs(e.id, sys.documentation, 'system-doc');

    for (const con of sys.containers ?? []) {
      const p = props(con);
      let ce = containersByNum.get(Number(con.properties?.[portfolioIdProperty]));
      if (!ce) {
        ce = add({ id: `S-CONTAINER-${con.id}`, kind: 'container', name: con.name, description: con.description, product: e.id, deployments: [], components: [], structurizrOnly: true });
        e.containers.push(ce.id);
      }
      Object.assign(ce, { structurizrId: con.id, structurizrDslId: p.dslId, structurizrTechnology: con.technology || undefined, tags: con.tags });
      if (!ce.code_repository && con.properties?.Repository) ce.code_repository = con.properties.Repository;
      sid.set(con.id, ce.id);
      addDocs(ce.id, con.documentation, 'container-doc');

      for (const comp of con.components ?? []) {
        const cp = props(comp);
        const me = add({
          id: `S-COMPONENT-${comp.id}`,
          kind: 'component',
          name: comp.name,
          description: comp.description,
          technology: comp.technology || undefined,
          tags: comp.tags,
          container: ce.id,
          product: e.id,
          structurizrDslId: cp.dslId,
          properties: cp.extra,
        });
        ce.components.push(me.id);
        sid.set(comp.id, me.id);
      }
    }
  }

  for (const person of structurizr.model.people ?? []) {
    add({ id: `S-PERSON-${person.id}`, kind: 'person', name: person.name, description: person.description, location: person.location, tags: person.tags });
    sid.set(person.id, `S-PERSON-${person.id}`);
  }

  // Deployment topology: instances map onto their container; infrastructure nodes become entities.
  const deploymentRels = [];
  const walkNode = (node, trail) => {
    const pathName = trail ? `${trail} / ${node.name}` : node.name;
    sid.set(node.id, `S-NODE-${node.id}`);
    entities[`S-NODE-${node.id}`] = { id: `S-NODE-${node.id}`, kind: 'deployment-node', name: node.name, path: pathName, environment: node.environment, technology: node.technology || undefined };
    for (const r of node.relationships ?? []) deploymentRels.push([r, node.environment]);
    for (const inst of node.containerInstances ?? []) {
      if (sid.has(inst.containerId)) sid.set(inst.id, sid.get(inst.containerId));
      for (const r of inst.relationships ?? []) deploymentRels.push([r, node.environment]);
    }
    for (const inst of node.softwareSystemInstances ?? []) {
      if (sid.has(inst.softwareSystemId)) sid.set(inst.id, sid.get(inst.softwareSystemId));
      for (const r of inst.relationships ?? []) deploymentRels.push([r, node.environment]);
    }
    for (const infra of node.infrastructureNodes ?? []) {
      add({ id: `S-INFRA-${infra.id}`, kind: 'infrastructure', name: infra.name, description: infra.description, technology: infra.technology || undefined, environment: node.environment, path: pathName, tags: infra.tags });
      sid.set(infra.id, `S-INFRA-${infra.id}`);
      for (const r of infra.relationships ?? []) deploymentRels.push([r, node.environment]);
    }
    for (const child of node.children ?? []) walkNode(child, pathName);
  };
  for (const node of structurizr.model.deploymentNodes ?? []) walkNode(node, '');

  const modelRels = [];
  const collect = (el) => {
    for (const r of el.relationships ?? []) modelRels.push(r);
    (el.containers ?? []).forEach(collect);
    (el.components ?? []).forEach(collect);
  };
  (structurizr.model.softwareSystems ?? []).forEach(collect);
  (structurizr.model.people ?? []).forEach(collect);

  // linkedRelationshipId marks a relationship Structurizr implied from another one: keep only the explicit ones.
  const usedNodes = new Set();
  for (const [r, environment] of [...modelRels.map((r) => [r, undefined]), ...deploymentRels]) {
    if (r.linkedRelationshipId) continue;
    const from = sid.get(r.sourceId);
    const to = sid.get(r.destinationId);
    if (!from || !to) continue;
    for (const id of [from, to]) if (id.startsWith('S-NODE-')) usedNodes.add(id);
    relations.push({ from, to, type: 'uses', label: r.description || undefined, technology: r.technology || undefined, environment, source: 'structurizr' });
  }
  for (const id of Object.keys(entities)) if (id.startsWith('S-NODE-') && !usedNodes.has(id)) delete entities[id];

  addDocs('WORKSPACE', structurizr.documentation, 'workspace-doc');

  // ---- TurboEA ---------------------------------------------------------------------------------
  const s = tea.sheets;
  const teaBase = (tea.manifest.source_url ?? '').replace(/\/$/, '');
  const parentOf = new Map(tea.cardsIndex.map((c) => [c.id, c.parent_id]));
  const relTypes = new Map((s.RelationTypes ?? []).map((t) => [t.key, t]));

  for (const c of s.Cards ?? []) {
    const attributes = json(c.attributes, {});
    const lifecycle = json(c.lifecycle, {});
    const parent = parentOf.get(c.source_id);
    add({
      id: `TEA-${c.source_id}`,
      kind: `turboea:${c.type}`,
      name: c.name,
      subtype: c.subtype ?? undefined,
      description: c.description ?? undefined,
      status: c.status,
      approvalStatus: c.approval_status ?? undefined,
      parent: parent ? `TEA-${parent}` : undefined,
      parentPath: c.parent_path || undefined,
      externalId: c.external_id ?? undefined,
      alias: c.alias ?? undefined,
      ...(typeof attributes === 'object' && attributes ? attributes : {}),
      lifecycle: Object.keys(lifecycle ?? {}).length ? lifecycle : undefined,
      url: `${teaBase}/cards/${c.source_id}`,
    });
  }
  const card = (id) => entities[`TEA-${id}`];
  for (const t of s.CardTags ?? []) if (card(t.card_id)) push(card(t.card_id), 'tags', `${t.group_name}/${t.tag_name}`);
  for (const st of s.Stakeholders ?? []) if (card(st.card_id__id)) push(card(st.card_id__id), 'stakeholders', { role: st.role, email: st.user_id__email });
  for (const d of s.Documents ?? []) if (card(d.card_id__id)) push(card(d.card_id__id), 'links', { name: d.name, type: d.type, url: d.url });
  for (const r of s.Relations ?? []) {
    if (!card(r.source_card_id) || !card(r.target_card_id)) continue;
    const t = relTypes.get(r.type);
    relations.push({
      from: `TEA-${r.source_card_id}`,
      to: `TEA-${r.target_card_id}`,
      type: r.type,
      label: t?.label ?? r.type,
      reverseLabel: t?.reverse_label ?? undefined,
      description: r.description ?? undefined,
      attributes: (() => {
        const a = json(r.attributes, {});
        return a && Object.keys(a).length ? a : undefined;
      })(),
      source: 'turboea',
    });
  }
  for (const a of s.Adrs ?? []) {
    docs.push({ id: `TEA-ADR-${a.id}`, kind: 'turboea-adr', owner: 'TURBOEA', title: `${a.reference_number ?? ''} ${a.title}`.trim(), status: a.status, content: [a.context, a.decision, a.consequences, a.alternatives_considered].filter(Boolean).join('\n\n') });
  }
  for (const [i, p] of (s.Principles ?? []).entries()) {
    docs.push({ id: `TEA-PRINCIPLE-${i}`, kind: 'principle', owner: 'TURBOEA', title: p.title, content: [p.description, p.rationale && `Rationale: ${p.rationale}`, p.implications && `Implications: ${p.implications}`].filter(Boolean).join('\n\n') });
  }

  // ---- Cross-source links ----------------------------------------------------------------------
  for (const e of Object.values(entities)) {
    if (e.kind === 'product' && e.turboea_url) {
      const id = `TEA-${e.turboea_url.split('/').filter(Boolean).pop()}`;
      if (entities[id]) {
        e.turboeaCard = id;
        push(entities[id], 'products', e.id);
        const c = entities[id];
        // Promote the TurboEA assessment onto the product, where it is filtered on most.
        for (const k of ['businessCriticality', 'hostingType', 'timeModel', 'commercialApplication', 'hasAiFeatures', 'functionalSuitability', 'technicalSuitability']) {
          if (c[k] !== undefined) e[k] = c[k];
        }
        if (c.lifecycle) e.turboeaLifecycle = c.lifecycle;
        const owners = (role) => (c.stakeholders ?? []).filter((x) => x.role === role).map((x) => x.email);
        if (owners('technicalApplicationOwner').length) e.technicalApplicationOwners = owners('technicalApplicationOwner');
        if (owners('businessApplicationOwner').length) e.businessApplicationOwners = owners('businessApplicationOwner');
      }
    }
    if (e.kind === 'turboea:ITComponent' && e.externalId && technologies.has(e.externalId)) {
      e.technology = e.externalId;
      technologies.get(e.externalId).turboeaCard = e.id;
    }
  }
  for (const r of Object.values(entities)) {
    if (r.kind === 'repo') r.mapped = r.containers.length > 0;
  }

  return { meta, entities, relations, docs };
}
