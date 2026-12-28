export class ArtifactError extends Error {
  constructor(key: string, path: string, reason: string) {
    super(`artifact ${key} (${path}): ${reason}`);
  }
}
