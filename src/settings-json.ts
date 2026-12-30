// Keep the latest global/project pair. Callers still perform their own path,
// trust and revision checks. Compare bytes, never just file size or mtime.
const recent = new Map<string, { bytes: Buffer; parsed: unknown }>();

export function parseSettingsJson(path: string, bytes: Buffer): unknown {
  let entry = recent.get(path);
  if (!entry || !entry.bytes.equals(bytes)) {
    const parsed: unknown = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    entry = { bytes: Buffer.from(bytes), parsed };
  }
  recent.delete(path);
  recent.set(path, entry);
  if (recent.size > 2) recent.delete(recent.keys().next().value!);
  // Settings writers normalize and patch nested fields in place.
  return structuredClone(entry.parsed);
}
