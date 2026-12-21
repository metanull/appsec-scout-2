import { sync } from './sync.js';
import { modelPath } from './config.js';

try {
  const model = await sync();
  const kinds = {};
  for (const e of Object.values(model.entities)) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  console.error(`\nWrote ${modelPath()}`);
  console.error(`entities: ${JSON.stringify(kinds)}`);
  console.error(`relations: ${model.relations.length}, docs: ${model.docs.length}`);
} catch (e) {
  console.error(`sync failed: ${e.message}`);
  process.exitCode = 1;
}
