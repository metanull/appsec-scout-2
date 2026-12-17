# ea-mcp

A side tool of this repository, not part of the AppSec Scout app: it has its own Node toolchain, is not covered by the
Laravel CI gates, and nothing from it is built into the images (`.dockerignore` excludes its `node_modules`, `data` and
local config).

It keeps a local, read-only snapshot of an organization's enterprise architecture and serves it to Claude through MCP,
so Claude can answer questions such as "what depends on this product, and over which protocols?", "which repository
builds this container?" or "which tier-1 services have no authentication recorded?".

## Sources

All read through the Azure DevOps REST API with an Entra token from the signed-in Azure CLI (no PAT). Each source is the
newest successful run of a pipeline that publishes an export artifact; which pipelines is local configuration.

| Source | Artifact content | What it adds |
|---|---|---|
| Portfolio inventory | a zip of table dumps (`products`, `containers`, `relationships`, `containerdeployments`, ...) | Products and containers (the hub ids), tier, lifecycle status, owners, C/I/A levels, self-assessed scores and security checklist, repo and pipeline URLs, deployments, capabilities, data entities |
| Structurizr | the compiled `workspace.json` (the DSL is never parsed) | Explicit C4 relationships (people, systems, containers, components) with protocol, deployment topology, system docs and ADRs |
| TurboEA | a card index and a workspace bundle (`workspace.xlsx`) | EA cards (applications, interfaces, data objects, IT components, capabilities, processes, organizations, providers, initiatives) and their relations; business criticality, hosting type, time model, lifecycle, application owners |
| Azure DevOps | `_apis/git/repositories` | Every repository of the organization, so containers resolve to real repos and unmapped repos show up |

Each Structurizr element names its portfolio row number in a property (configured), and each portfolio product links
its TurboEA card, so the three merge onto the same product/container ids.

## Setup

Requires Node 20+ and the Azure CLI signed in to the organization's tenant (`az login`).

```powershell
Copy-Item ea-mcp.config.example.json ea-mcp.config.json   # then fill it in
npm install
npm run sync     # download the newest exports and build data/model.json
npm run smoke    # start the server over stdio and exercise every tool
```

`ea-mcp.config.json` is git-ignored and holds everything organization-specific: the Azure DevOps organization and
project, the Structurizr property holding the portfolio row number, and the definition id and artifact name of each
export pipeline. Nothing has a default: a missing or placeholder value stops the sync with the list of what to fill in.
`EA_CONFIG` points at another file; `EA_DATA_DIR` moves the snapshot; `AZ_PATH` names the az executable;
`EA_ADO_TOKEN` supplies a token instead of asking the Azure CLI.

Register with Claude Code at user scope (every project), with the path of this folder:

```powershell
claude mcp add --scope user ea -- node "<repo>\tools\ea-mcp\src\server.js"
claude mcp remove ea -s user
```

## Tools

| Tool | Use |
|---|---|
| `ea_overview` | Snapshot provenance (pipeline runs, export times), counts, every field per entity kind and the values of low-cardinality fields |
| `ea_search` | Find anything by name, id, alias or description words |
| `ea_get` | One entity with links resolved, relation counts and its docs |
| `ea_relations` | Inbound/outbound interconnections (label, protocol, environment), rolled up per product, optionally deeper |
| `ea_find_repo` | AzDO repo URL / project URL / `project/repo` / name / project → containers and products; `urls` maps a batch at once |
| `ea_list` | Portfolio-wide filters (`"*"` present, `"!"` missing, `"~x"` substring, `">n"` numeric, arrays = any of) |
| `ea_docs` | Search or read Structurizr docs and ADRs, TurboEA ADRs and principles |
| `ea_refresh` | Re-run the sync from inside a conversation |

## Using it with the AppSec Scout MCP server

Both servers can be connected to the same Claude session. AppSec Scout holds the live security data (alerts, local
findings, SBOMs: `find-advisory-impact`, `find-package-usage`, `get-sbom`, `list-sbom-components`); this tool holds the
architecture. The join key is the Azure DevOps URL: an AppSec Scout AzDO container's `url` is its repo web URL and an
AzDO system's `url` is its DevOps project URL, both of which `ea_find_repo` accepts (`urls` for a batch). A typical
chain: `find-advisory-impact` for a CVE → `ea_find_repo` with the affected containers' URLs (product, tier, business
criticality, C/I/A) → `ea_relations` on the worst-placed products (who depends on them). Containers from AppScan or
Detectify carry no repo URL: match them by name with `ea_search`.

Portfolio-wide analysis (every product ranked by vulnerability exposure × criticality) needs bulk data from AppSec
Scout; the intended route is a read-only snapshot export command in the app that `npm run sync` can ingest, not direct
database access.

## Ids

`PRODUCT-…`, `CONTAINER-…`, `TECHNOLOGY-…`, `BP-…` (portfolio inventory) · `S-COMPONENT-n`, `S-PERSON-n`, `S-INFRA-n`,
`S-NODE-n` (Structurizr-only) · `TEA-<uuid>` (TurboEA, kind `turboea:<Type>`) · `REPO-<guid>` (Azure DevOps).

## Data

`data/` is git-ignored. `data/model.json` is the joined model the server reads; `data/raw/` keeps the untouched exports
and the repository list for ad-hoc inspection. The exports include work email addresses of owners and stakeholders and
the organization's internal names and URLs: keep the folder, like the config, local. The TurboEA change log is not
downloaded.
