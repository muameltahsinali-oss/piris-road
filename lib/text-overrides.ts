import fs from 'node:fs';
import path from 'node:path';
import { cache } from 'react';
import { storage } from '@/lib/storage';

/**
 * Text overrides edited from the admin dashboard (/admin/texts).
 *
 * The site looks text up by its English source string (see lib/i18n.ts). An
 * override replaces what that source renders as, per language:
 *   en[source] — new English wording
 *   ar[source] — new or corrected Arabic translation
 * Sources themselves never change, so content files stay the fallback and an
 * override can always be reset.
 *
 * Stored as one document ("texts") in lib/storage.ts. Read once per render
 * (React cache) — pages are prerendered and only re-render on revalidation,
 * so this is a handful of reads per page every few minutes at most.
 */

export type TextOverrides = { en: Record<string, string>; ar: Record<string, string> };

const DOC = 'texts';

async function load(): Promise<TextOverrides> {
  try {
    const raw = await storage().getDoc<Partial<TextOverrides>>(DOC);
    return { en: raw?.en ?? {}, ar: raw?.ar ?? {} };
  } catch (err) {
    // Never take the public site down over the overrides: fall back to the defaults.
    console.error('[texts] could not read overrides', err);
    return { en: {}, ar: {} };
  }
}

export const getTextOverrides = cache(load);

/**
 * Set (or, with null, remove) the override for one source string in each
 * language. Only the dashboard writes this document, one save at a time.
 */
export async function saveTextOverride(source: string, values: { en?: string | null; ar?: string | null }) {
  const data = await load();
  for (const lang of ['en', 'ar'] as const) {
    const v = values[lang];
    if (v === undefined) continue;
    if (v === null) delete data[lang][source];
    else data[lang][source] = v;
  }
  await storage().putDoc(DOC, data);
  return data;
}

/**
 * Build-time capture for the dashboard's text catalog: when TEXT_CATALOG_DIR
 * is set (only by scripts/text-catalog.mjs), every source string the pages
 * render is appended to a per-process file there.
 */
const captured = new Set<string>();
export function captureSource(source: string) {
  const dir = process.env.TEXT_CATALOG_DIR;
  if (!dir || captured.has(source)) return;
  captured.add(source);
  try {
    fs.appendFileSync(path.join(dir, `${process.pid}.jsonl`), JSON.stringify(source) + '\n');
  } catch {
    // Capture is best-effort; never break a render over it.
  }
}
