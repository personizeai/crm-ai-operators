import { readdir } from "node:fs/promises";
import path from "node:path";
import { loadCollectionManifest, COLLECTION_DIRS, type CollectionManifest } from "../../core/lib/crm-field-map.js";

export async function interchangeSlugs(): Promise<string[]> {
  const slugs = new Set<string>();
  for (const dir of COLLECTION_DIRS) {
    let files: string[] = [];
    try {
      files = await readdir(dir);
    } catch {
      continue; // manifests/local is optional
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const slug = path.basename(file, ".json");
      const manifest = await loadCollectionManifest(slug).catch(() => undefined);
      if (manifest?.interchange) slugs.add(slug);
    }
  }
  return [...slugs].sort();
}

export async function loadInterchangeManifests(): Promise<CollectionManifest[]> {
  const slugs = await interchangeSlugs();
  return Promise.all(slugs.map((slug) => loadCollectionManifest(slug)));
}
