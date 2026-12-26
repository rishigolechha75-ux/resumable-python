/** Syntax tree node shapes. Every node carries the source line it started on. */

export interface Comp { target: Expr; iter: Expr; ifs: Expr[] }
export interface Arg { name: string; def: Expr | null }
export interface Params { pos: Arg[]; posOnly: number; vararg: string | null; kwonly: Arg[]; kwarg: string | null }

export type Expr = { line: number } & (
  | { t: 'Const'; v: null | boolean | number | bigint | string | { float: number } | { ellipsis: true } }
  | { t: 'Name'; id: string }
  | { t: 'BinOp'; op: string; l: Expr; r: Expr }
  | { t: 'Unary'; op: string; e: Expr }
  | { t: 'Bool'; op: 'and' | 'or'; vs: Expr[] }
  | { t: 'Compare'; l: Expr; ops: string[]; rs: Expr[] }
  | { t: 'Call'; f: Expr; args: Expr[]; kws: { name: string | null; v: Expr }[] }
  | { t: 'Attr'; e: Expr; name: string }
  | { t: 'Sub'; e: Expr; i: Expr }
  | { t: 'Slice'; a: Expr | null; b: Expr | null; c: Expr | null }
  | { t: 'Tuple' | 'List' | 'Set'; es: Expr[] }
  | { t: 'Dict'; ks: (Expr | null)[]; vs: Expr[] }
  | { t: 'IfExp'; c: Expr; a: Expr; b: Expr }
  | { t: 'Lambda'; params: Params; body: Expr }
  | { t: 'Comp'; kind: 'list' | 'set' | 'dict' | 'gen'; elt: Expr; val: Expr | null; gens: Comp[] }
  | { t: 'FStr'; parts: (string | { e: Expr; conv: string; spec: Expr | null })[] }
  | { t: 'Star'; e: Expr }
  | { t: 'Walrus'; id: string; e: Expr }
  | { t: 'Yield'; e: Expr | null }
  | { t: 'YieldFrom'; e: Expr }
);

export interface Handler { type: Expr | null; name: string | null; body: Stmt[]; line: number }

export type Stmt = { line: number } & (
  | { t: 'Expr'; e: Expr }
  | { t: 'Assign'; targets: Expr[]; v: Expr }
  | { t: 'AugAssign'; target: Expr; op: string; v: Expr }
  | { t: 'AnnAssign'; target: Expr; v: Expr | null }
  | { t: 'Return'; v: Expr | null }
  | { t: 'If'; c: Expr; a: Stmt[]; b: Stmt[] }
  | { t: 'While'; c: Expr; body: Stmt[]; orelse: Stmt[] }
  | { t: 'For'; target: Expr; iter: Expr; body: Stmt[]; orelse: Stmt[] }
  | { t: 'Def'; name: string; params: Params; body: Stmt[]; decs: Expr[] }
  | { t: 'Class'; name: string; bases: Expr[]; body: Stmt[]; decs: Expr[] }
  | { t: 'Try'; body: Stmt[]; handlers: Handler[]; orelse: Stmt[]; fin: Stmt[] }
  | { t: 'With'; items: { ctx: Expr; as: Expr | null }[]; body: Stmt[] }
  | { t: 'Raise'; e: Expr | null; cause: Expr | null }
  | { t: 'Assert'; c: Expr; msg: Expr | null }
  | { t: 'Del'; targets: Expr[] }
  | { t: 'Global' | 'Nonlocal'; names: string[] }
  | { t: 'Import'; names: { mod: string; as: string | null }[] }
  | { t: 'ImportFrom'; mod: string; names: { name: string; as: string | null }[] }
  | { t: 'Pass' | 'Break' | 'Continue' }
);
