import { unzipSync, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';

const ARRAY_TAGS = new Set(['sheet', 'Relationship', 'si', 'r', 'row', 'c']);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  isArray: (name, _jpath, _leaf, isAttribute) => !isAttribute && ARRAY_TAGS.has(name),
});

const text = (t) => (t == null ? '' : typeof t === 'object' ? String(t['#text'] ?? '') : String(t));
const richText = (node) => (node.t !== undefined ? text(node.t) : (node.r ?? []).map((r) => text(r.t)).join(''));

function columnIndex(ref) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Reads every sheet of an .xlsx into arrays of row objects keyed by the header row.
 * Cells the TurboEA exporter moved to an asset ("@@WSIO_OVERFLOW@@:<path>") are read back through resolveAsset.
 */
export function readWorkbook(bytes, { resolveAsset } = {}) {
  const files = unzipSync(bytes);
  const read = (p) => {
    if (!files[p]) throw new Error(`xlsx part missing: ${p}`);
    return parser.parse(strFromU8(files[p]));
  };

  const shared = files['xl/sharedStrings.xml'] ? (read('xl/sharedStrings.xml').sst.si ?? []).map(richText) : [];
  const rels = read('xl/_rels/workbook.xml.rels').Relationships.Relationship;
  const target = (id) => {
    const t = rels.find((r) => r['@_Id'] === id)?.['@_Target'];
    if (!t) throw new Error(`xlsx relationship ${id} not found`);
    return t.startsWith('/') ? t.slice(1) : `xl/${t}`;
  };

  const cellValue = (c) => {
    const type = c['@_t'];
    let v;
    if (type === 's') v = shared[Number(text(c.v))];
    else if (type === 'inlineStr') v = c.is ? richText(c.is) : '';
    else if (type === 'b') v = text(c.v) === '1';
    else if (type === 'str' || type === 'e') v = text(c.v);
    else if (c.v === undefined) v = null;
    else v = Number(text(c.v));
    if (typeof v === 'string' && v.startsWith('@@WSIO_OVERFLOW@@:') && resolveAsset) v = resolveAsset(v.slice('@@WSIO_OVERFLOW@@:'.length));
    return v;
  };

  const sheets = {};
  for (const sheet of read('xl/workbook.xml').workbook.sheets.sheet) {
    const ws = read(target(sheet['@_r:id'])).worksheet;
    const rows = (ws.sheetData?.row ?? []).map((row) => {
      const cells = [];
      for (const c of row.c ?? []) cells[columnIndex(c['@_r'])] = cellValue(c);
      return cells;
    });
    const header = rows[0] ?? [];
    sheets[sheet['@_name']] = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? null])));
  }
  return sheets;
}
