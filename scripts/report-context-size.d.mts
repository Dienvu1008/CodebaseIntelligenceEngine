export interface ContextSizeConfig {
  readonly threshold: number;
  readonly setIn: string;
}
export interface Flagged {
  readonly group: string;
  readonly name: string;
  readonly modules: number;
}
export type Sizes = Record<string, Record<string, number>>;
export function contextSizes(): Sizes;
export function readConfig(): ContextSizeConfig;
/** Contexts and adapter folders above the threshold, largest first. */
export function flagged(sizes?: Sizes, config?: ContextSizeConfig): Flagged[];
