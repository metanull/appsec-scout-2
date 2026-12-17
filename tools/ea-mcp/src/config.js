import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Everything specific to an organization (Azure DevOps organization, project, export pipelines) lives in a
// local, git-ignored config file: ea-mcp.config.json next to package.json, or the file named by EA_CONFIG.
// ea-mcp.config.example.json shows the shape. Nothing has a default: a missing value stops the sync.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_KEYS = ['portfolio', 'turboea', 'structurizr'];

export const configPath = () => process.env.EA_CONFIG ?? path.join(root, 'ea-mcp.config.json');
export const dataDir = () => process.env.EA_DATA_DIR ?? path.join(root, 'data');
export const modelPath = () => path.join(dataDir(), 'model.json');

const isPlaceholder = (v) => typeof v === 'string' && /^<.*>$/.test(v.trim());

/** Reads and validates the local config; only the sync needs it, the server works from the snapshot alone. */
export function loadConfig() {
  const file = configPath();
  if (!fs.existsSync(file)) {
    throw new Error(`No config at ${file}. Copy ea-mcp.config.example.json to ea-mcp.config.json and fill it in (it is git-ignored).`);
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = [];
  const need = (value, name) => {
    if (value === undefined || value === null || value === '' || isPlaceholder(value)) problems.push(name);
  };
  need(cfg.organization, 'organization');
  need(cfg.project, 'project');
  need(cfg.structurizrPortfolioIdProperty, 'structurizrPortfolioIdProperty');
  for (const key of SOURCE_KEYS) {
    const s = cfg.sources?.[key];
    if (!Number.isInteger(s?.definitionId) || s.definitionId <= 0) problems.push(`sources.${key}.definitionId`);
    need(s?.artifact, `sources.${key}.artifact`);
  }
  if (problems.length) throw new Error(`${file} is missing or has placeholder values for: ${problems.join(', ')}.`);
  return cfg;
}
