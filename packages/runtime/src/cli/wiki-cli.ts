/**
 * The `wiki` and `docs` command groups of the dev CLI: argument checks, output (text or `--json`) and exit codes.
 * The work itself is in wiki-validate.ts, docs-generate.ts and wiki-actions.ts.
 *
 *   cie dev wiki validate [--strict]                     exit 1 with --strict when an error or a stale link is found
 *   cie dev wiki adopt <file> [--id <pageId>]
 *   cie dev wiki resolve <pageId> <sectionId> --resolution <accept|keep|detach>
 *   cie dev docs generate [--kind <concept|module>[,...]]   exit 3 when a section was blocked by a conflict
 *   cie dev docs publish                                  exit 3 when a section was blocked by a conflict
 */
import type { DomainError } from '@cie/core';
import type { DevRuntime } from '../composition/dev-runtime.js';
import { formatGenerate, formatPublish, generateDrafts, publishDrafts } from './docs-generate.js';
import { adoptFile, isResolution, resolveFile } from './wiki-actions.js';
import { failsStrict, formatReport, validateWiki } from './wiki-validate.js';

/** Subcommands and the number of positional arguments each takes. */
export const WIKI_SUBCOMMANDS: ReadonlyMap<string, number> = new Map([
  ['wiki validate', 0],
  ['wiki adopt', 1],
  ['wiki resolve', 2],
  ['docs generate', 0],
  ['docs publish', 0],
]);

export const CONFLICT_EXIT = 3;

export interface WikiFlags {
  readonly strict?: boolean | undefined;
  readonly resolution?: string | undefined;
  readonly id?: string | undefined;
  readonly kind?: string | undefined;
}

function fail(error: DomainError): number {
  process.stderr.write(`cie: ${error.code}: ${error.message}\n`);
  return 1;
}

const usage = (message: string): number => {
  process.stderr.write(`cie: ${message}\n`);
  return 2;
};

function print(json: boolean, value: unknown, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(value)}\n` : text);
}

function kindsOf(flag: string | undefined): ReadonlySet<'concept' | 'module'> | null {
  if (flag === undefined) return new Set(['concept', 'module']);
  const parts = flag.split(',').map((s) => s.trim());
  return parts.every((p) => p === 'concept' || p === 'module') ? new Set(parts as ('concept' | 'module')[]) : null;
}

type Handler = (rt: DevRuntime, args: readonly string[], flags: WikiFlags, json: boolean) => Promise<number>;

const validate: Handler = async (rt, _args, flags, json) => {
  const r = await validateWiki(rt);
  if (!r.ok) return fail(r.error);
  print(json, r.value, formatReport(r.value));
  return flags.strict === true && failsStrict(r.value) ? 1 : 0;
};

const adopt: Handler = async (rt, args, flags, json) => {
  const r = await adoptFile(rt, args[0] ?? '', flags.id);
  if (!r.ok) return fail(r.error);
  print(json, r.value, `adopted ${r.value.path} as ${r.value.id}\n`);
  return 0;
};

const resolve: Handler = async (rt, args, flags, json) => {
  if (!isResolution(flags.resolution)) return usage('--resolution must be accept, keep or detach');
  const r = await resolveFile(rt, args[0] ?? '', args[1] ?? '', flags.resolution);
  if (!r.ok) return fail(r.error);
  print(json, r.value, `resolved ${r.value.page}#${r.value.section}: ${r.value.resolution}\n`);
  return 0;
};

const generate: Handler = async (rt, _args, flags, json) => {
  const kinds = kindsOf(flags.kind);
  if (kinds === null) return usage('--kind must be concept, module or both, separated by commas');
  const r = await generateDrafts(rt, kinds);
  if (!r.ok) return fail(r.error);
  print(json, r.value, formatGenerate(r.value));
  return r.value.conflicts.length > 0 ? CONFLICT_EXIT : 0;
};

const publish: Handler = async (rt, _args, _flags, json) => {
  const r = await publishDrafts(rt);
  if (!r.ok) return fail(r.error);
  print(json, r.value, formatPublish(r.value));
  return r.value.conflicts.length > 0 ? CONFLICT_EXIT : 0;
};

const HANDLERS: ReadonlyMap<string, Handler> = new Map([
  ['wiki validate', validate],
  ['wiki adopt', adopt],
  ['wiki resolve', resolve],
  ['docs generate', generate],
  ['docs publish', publish],
]);

export function wikiCommand(rt: DevRuntime, command: string, args: readonly string[], flags: WikiFlags, json: boolean): Promise<number> {
  const handler = HANDLERS.get(command);
  return handler === undefined ? Promise.resolve(usage(`unknown command ${command}`)) : handler(rt, args, flags, json);
}