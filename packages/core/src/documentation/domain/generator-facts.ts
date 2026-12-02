/**
 * The facts the template generators render (P04-08), read from a code graph and the claims of one revision. Plain
 * data, sorted, with no behaviour: a generator is a pure function of these, so the same revision always renders the
 * same section (DOC-003 and DOC-006 depend on that).
 *
 *   ConceptFacts     the code that realizes a concept: the subjects of `implements_concept` claims whose object it is
 *   ModuleFacts      the symbols a module file declares
 *   DependencyFacts  what a module imports and what imports it (`imports` edges)
 *   ComponentFacts   the modules that belong to an architecture component (given; no component producer exists yet)
 *
 * Lines are 1-based here (the graph stores 0-based ranges).
 */
import type { CodeEdge, CodeNode } from '../../code-intelligence/public.js';
import type { ClaimRecord } from '../../knowledge/public.js';

export interface GraphView {
  readonly nodes: readonly CodeNode[];
  readonly edges: readonly CodeEdge[];
}

export interface LocationRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly path: string;
  readonly line: number;
  readonly exported: boolean;
  /** The claim status behind the row, or null when the row is a plain fact of the code. */
  readonly status: string | null;
}

export interface ConceptFacts {
  readonly concept: string;
  readonly rows: readonly LocationRow[];
  /** The claims the rows come from. */
  readonly claims: readonly string[];
}

export interface ModuleFacts {
  readonly module: string;
  readonly path: string;
  readonly symbols: readonly LocationRow[];
}

export interface DependencyRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly precision: string | null;
}

export interface DependencyFacts {
  readonly subject: string;
  readonly imports: readonly DependencyRow[];
  readonly importedBy: readonly DependencyRow[];
}

export interface ComponentFacts {
  readonly component: string;
  readonly members: readonly LocationRow[];
}

const byString = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);
const byLocation = (a: LocationRow, b: LocationRow): number => byString(a.path, b.path) || a.line - b.line || byString(a.id, b.id);
const nodesById = (g: GraphView): Map<string, CodeNode> => new Map(g.nodes.map((n) => [n.id as string, n]));

function row(n: CodeNode, status: string | null): LocationRow {
  return { id: n.id, name: n.symbol === null ? n.name : n.symbol.qualifiedName, kind: n.symbol === null ? n.kind : n.symbol.kind, path: n.file ?? '', line: n.symbol === null ? 1 : n.symbol.range.startLine + 1, exported: n.symbol?.exported ?? false, status };
}

/** The code that realizes `concept`, from the `implements_concept` claims that name it. Subjects missing from the graph are left out. */
export function conceptFacts(concept: string, graph: GraphView, claims: readonly ClaimRecord[]): ConceptFacts {
  const nodes = nodesById(graph);
  const rows = new Map<string, LocationRow>();
  const used: string[] = [];
  for (const c of claims) {
    if (c.predicate !== 'implements_concept' || c.object.id !== concept) continue;
    const n = nodes.get(c.subject.id);
    if (n === undefined) continue;
    rows.set(n.id, row(n, c.status));
    used.push(c.id);
  }
  return { concept, rows: [...rows.values()].sort(byLocation), claims: used.sort(byString) };
}

/** The symbols declared in the file of `moduleId`, in source order. */
export function moduleFacts(moduleId: string, graph: GraphView): ModuleFacts | null {
  const module = nodesById(graph).get(moduleId);
  if (module === undefined || module.kind !== 'module' || module.file === null) return null;
  const symbols = graph.nodes.filter((n) => n.kind === 'symbol' && n.file === module.file).map((n) => row(n, null));
  return { module: moduleId, path: module.file, symbols: symbols.sort(byLocation) };
}

const dependency = (id: string, graph: Map<string, CodeNode>, e: CodeEdge): DependencyRow => ({ id, kind: graph.get(id)?.kind ?? 'unresolved', status: e.status, precision: e.precision });

/** What `subject` imports and what imports it. */
export function dependencyFacts(subject: string, graph: GraphView): DependencyFacts {
  const nodes = nodesById(graph);
  const imports = graph.edges.filter((e) => e.type === 'imports' && e.from === subject).map((e) => dependency(e.to, nodes, e));
  const importedBy = graph.edges.filter((e) => e.type === 'imports' && e.to === subject).map((e) => dependency(e.from, nodes, e));
  const order = (a: DependencyRow, b: DependencyRow): number => byString(a.id, b.id);
  return { subject, imports: imports.sort(order), importedBy: importedBy.sort(order) };
}

/** The member modules of a component, with their files. Members the graph does not know are left out. */
export function componentFacts(component: string, memberIds: readonly string[], graph: GraphView): ComponentFacts {
  const nodes = nodesById(graph);
  const members = memberIds.flatMap((id) => {
    const n = nodes.get(id);
    return n === undefined || n.kind !== 'module' ? [] : [row(n, null)];
  });
  return { component, members: members.sort(byLocation) };
}
