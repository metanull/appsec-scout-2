import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { loadConfig, dataDir, modelPath } from './config.js';
import { AzDo } from './azdo.js';
import { readWorkbook } from './xlsx.js';
import { buildModel } from './model.js';

const PORTFOLIO_TABLES = ['products', 'containers', 'technologies', 'relationships', 'productcapabilities', 'productentities', 'containerdeployments', 'businessprocesses'];

const base = (p) => p.split('/').pop();
const findEntry = (files, test, what) => {
  const key = Object.keys(files).find((k) => test(base(k)));
  if (!key) throw new Error(`${what} not found in artifact (entries: ${Object.keys(files).slice(0, 10).join(', ')})`);
  return files[key];
};
const readJson = (bytes) => JSON.parse(strFromU8(bytes));

function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

async function fetchSource(azdo, cfg, key, log) {
  const src = cfg.sources[key];
  const { build, artifact } = await azdo.latestBuildWithArtifact(src.definitionId, src.artifact);
  log(`${key}: build ${build.buildNumber} (#${build.id}, finished ${build.finishTime}), downloading its artifact...`);
  const files = unzipSync(await azdo.downloadArtifact(artifact));
  return {
    files,
    provenance: {
      pipeline: build.definition?.name,
      definitionId: src.definitionId,
      artifact: src.artifact,
      buildId: build.id,
      buildNumber: build.buildNumber,
      finishTime: build.finishTime,
      sourceVersion: build.sourceVersion,
      buildUrl: build._links?.web?.href,
    },
  };
}

/** Downloads the newest exports, keeps a raw snapshot under data/raw and writes the joined data/model.json. */
export async function sync({ log = (m) => console.error(m) } = {}) {
  const cfg = loadConfig();
  const azdo = new AzDo(cfg);
  const raw = path.join(dataDir(), 'raw');

  log('azdo: listing repositories...');
  const repos = await azdo.repositories();
  writeFile(path.join(raw, 'azdo', 'repositories.json'), JSON.stringify(repos, null, 1));

  // Portfolio inventory: the artifact holds one zip of table dumps.
  const pf = await fetchSource(azdo, cfg, 'portfolio', log);
  const tables = unzipSync(findEntry(pf.files, (n) => n.endsWith('.zip'), 'portfolio table zip'));
  const portfolio = {};
  for (const name of PORTFOLIO_TABLES) {
    const bytes = findEntry(tables, (n) => n === `${name}.json`, `${name}.json`);
    portfolio[name] = readJson(bytes);
    writeFile(path.join(raw, 'portfolio', `${name}.json`), bytes);
  }
  const pfManifest = readJson(findEntry(tables, (n) => n === 'manifest.json', 'portfolio manifest'));
  writeFile(path.join(raw, 'portfolio', 'manifest.json'), JSON.stringify(pfManifest, null, 1));

  // TurboEA: a card index plus a workspace bundle zip (manifest, workspace.xlsx, assets).
  const te = await fetchSource(azdo, cfg, 'turboea', log);
  const cardsIndexBytes = findEntry(te.files, (n) => n.startsWith('cards-') && n.endsWith('.json'), 'TurboEA card index');
  const bundle = unzipSync(findEntry(te.files, (n) => n.startsWith('workspace-') && n.endsWith('.zip'), 'TurboEA workspace bundle'));
  const xlsx = findEntry(bundle, (n) => n === 'workspace.xlsx', 'workspace.xlsx');
  const teaManifest = readJson(findEntry(bundle, (n) => n === 'manifest.json', 'TurboEA manifest'));
  const sheets = readWorkbook(xlsx, {
    resolveAsset: (p) => {
      const bytes = bundle[`assets/${p}`];
      if (!bytes) throw new Error(`TurboEA overflow asset missing: ${p}`);
      return strFromU8(bytes);
    },
  });
  writeFile(path.join(raw, 'turboea', 'cards.json'), cardsIndexBytes);
  writeFile(path.join(raw, 'turboea', 'workspace.xlsx'), xlsx);
  writeFile(path.join(raw, 'turboea', 'manifest.json'), JSON.stringify(teaManifest, null, 1));
  const tea = { sheets, manifest: teaManifest, cardsIndex: readJson(cardsIndexBytes).cards };

  // Structurizr: the compiled workspace.json (never parse the DSL ourselves).
  const st = await fetchSource(azdo, cfg, 'structurizr', log);
  const wsBytes = findEntry(st.files, (n) => n === 'workspace.json', 'workspace.json');
  writeFile(path.join(raw, 'structurizr', 'workspace.json'), wsBytes);
  const structurizr = readJson(wsBytes);

  const meta = {
    syncedAt: new Date().toISOString(),
    organization: cfg.organization,
    project: cfg.project,
    sources: {
      portfolio: { ...pf.provenance, exportedAt: pfManifest.exportedAt, environment: pfManifest.environment },
      turboea: { ...te.provenance, exportedAt: teaManifest.exported_at, appVersion: teaManifest.app_version, sourceUrl: teaManifest.source_url },
      structurizr: { ...st.provenance, workspace: structurizr.name },
      azdoRepos: { count: repos.length },
    },
  };

  log('building model...');
  const model = buildModel({ portfolio, structurizr, tea, repos, meta, portfolioIdProperty: cfg.structurizrPortfolioIdProperty });
  writeFile(modelPath(), JSON.stringify(model));
  return model;
}
