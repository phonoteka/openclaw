export type RuntimeImportOptions = {
  allowedRuntimeSpecs?: ReadonlyArray<string>;
};

export function isKnownRuntimeImport(spec: string, allowedSpecs: ReadonlyArray<string>): boolean {
  return allowedSpecs.includes(spec);
}

function normalizeRuntimeSpec(parts: readonly string[]): string {
  return parts.join("");
}

export async function importRuntimeModule<T>(
  baseUrl: string,
  parts: readonly string[],
  options?: RuntimeImportOptions,
): Promise<T> {
  const spec = normalizeRuntimeSpec(parts);
  if (options?.allowedRuntimeSpecs && !isKnownRuntimeImport(spec, options.allowedRuntimeSpecs)) {
    throw new Error(`Blocked unexpected runtime import: ${spec}`);
  }
  return (await import(new URL(spec, baseUrl).href)) as T;
}
