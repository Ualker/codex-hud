export function currentBuildId(root: string): string | null;
export function matchesBuild(source: string, artifacts?: string): boolean;
export function buildState(runtime: Record<string, unknown> | null, root: string, id: string | null): 'current' | 'outdated' | 'unknown';
