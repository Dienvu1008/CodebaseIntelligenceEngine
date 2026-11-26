export const EXPORT_LIMIT: number;
export function countExports(file: string): number;
/** Every source module under packages/*\/src with its export count, as repo-relative '/' paths. */
export function exportCounts(): Record<string, number>;
