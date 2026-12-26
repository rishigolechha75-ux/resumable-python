/** Built-in classes, exception classes and `type()`. Shared by all VMs and never mutated after load. */
import {
  EnumerateIter, type PyBuiltin, PyBuiltin as Builtin, PyCell, PyClass, PyClassMethod, PyCode, PyDict, PyDictView, PyEllipsis, PyError,
  PyException, PyExternal, PyFloat, PyFunction, PyGenerator, PyInstance, PyList, PyMatch, PyMethod, PyModule,
  PyNotImplemented, PyNS, PyPattern, PyProperty, PyRange, PySet, PySlice, PyStatic, PySuper, PyTuple, SeqIter,
  StrIter, TableIter, ReversedIter, type Value, ZipIter,
} from './objects.ts';

export const CLASSES = new Map<string, PyClass>();

function cls(name: string, base?: PyClass): PyClass {
  const c = new PyClass(name, base ? [base] : [], new PyNS());
  c.builtin = c.native = true;
  CLASSES.set(name, c);
  return c;
}

export const T = (() => {
  const object = cls('object');
  const t = (n: string, b = object) => cls(n, b);
  const int = t('int');
  const dict = t('dict');
  return {
    object, type: t('type'), int, bool: t('bool', int), float: t('float'), str: t('str'), none: t('NoneType'), list: t('list'),
    tuple: t('tuple'), dict, defaultdict: t('defaultdict', dict), Counter: t('Counter', dict), OrderedDict: t('OrderedDict', dict),
    set: t('set'), frozenset: t('frozenset'), range: t('range'), slice: t('slice'), function: t('function'),
    builtin: t('builtin_function_or_method'), method: t('method'), generator: t('generator'), module: t('module'),
    ellipsis: t('ellipsis'), notimpl: t('NotImplementedType'), cell: t('cell'), code: t('code'), property: t('property'),
    staticmethod: t('staticmethod'), classmethod: t('classmethod'), super: t('super'), listiter: t('list_iterator'), tupleiter: t('tuple_iterator'),
    rangeiter: t('range_iterator'), striter: t('str_iterator'), dictkeyiter: t('dict_keyiterator'), dictvaliter: t('dict_valueiterator'),
    dictitemiter: t('dict_itemiterator'), setiter: t('set_iterator'), revlist: t('list_reverseiterator'), revseq: t('reversed'),
    enumerate: t('enumerate'), zip: t('zip'), keys: t('dict_keys'), values: t('dict_values'), items: t('dict_items'), pattern: t('Pattern'), match: t('Match'),
  };
})();

const EXC_TREE: Record<string, string> = {
  Exception: 'BaseException', GeneratorExit: 'BaseException', KeyboardInterrupt: 'BaseException', SystemExit: 'BaseException',
  ArithmeticError: 'Exception', AssertionError: 'Exception', AttributeError: 'Exception', EOFError: 'Exception',
  ImportError: 'Exception', LookupError: 'Exception', MemoryError: 'Exception', NameError: 'Exception', OSError: 'Exception',
  RuntimeError: 'Exception', StopIteration: 'Exception', SyntaxError: 'Exception', TypeError: 'Exception', ValueError: 'Exception', Warning: 'Exception',
  OverflowError: 'ArithmeticError', ZeroDivisionError: 'ArithmeticError', FloatingPointError: 'ArithmeticError',
  ModuleNotFoundError: 'ImportError', IndexError: 'LookupError', KeyError: 'LookupError', UnboundLocalError: 'NameError',
  FileNotFoundError: 'OSError', PermissionError: 'OSError', TimeoutError: 'OSError', ConnectionError: 'OSError', FileExistsError: 'OSError',
  NotImplementedError: 'RuntimeError', RecursionError: 'RuntimeError', UnicodeError: 'ValueError', DeprecationWarning: 'Warning', UserWarning: 'Warning', RuntimeWarning: 'Warning',
};
export const EXC = (() => {
  const out: Record<string, PyClass> = Object.create(null);
  out.BaseException = cls('BaseException', T.object);
  out.BaseException.isExc = true;
  for (const [name, base] of Object.entries(EXC_TREE)) out[name] = cls(name, out[base]);
  return out;
})();

/** Builds a throwable Python exception. */
export function err(type: string, ...args: Value[]): PyError { return new PyError(new PyException(EXC[type], args)); }

export function typeOf(v: Value): PyClass {
  switch (typeof v) {
    case 'number': case 'bigint': return T.int;
    case 'string': return T.str;
    case 'boolean': return T.bool;
  }
  if (v === null) return T.none;
  if (v instanceof PyInstance) return v.cls;
  if (v instanceof PyFloat) return T.float;
  if (v instanceof PyList) return T.list;
  if (v instanceof PyTuple) return T.tuple;
  if (v instanceof PyDict) return T[v.kind];
  if (v instanceof PySet) return v.frozen ? T.frozenset : T.set;
  if (v instanceof PyFunction) return T.function;
  if (v instanceof PyClass) return T.type;
  if (v instanceof Builtin || v instanceof PyExternal) return T.builtin;
  if (v instanceof PyMethod) return v.fn instanceof Builtin ? T.builtin : T.method;
  if (v instanceof PyRange) return T.range;
  if (v instanceof PyGenerator) return T.generator;
  if (v instanceof PyDictView) return T[v.kind];
  if (v instanceof PySlice) return T.slice;
  if (v instanceof PyModule) return T.module;
  if (v instanceof PyPattern) return T.pattern;
  if (v instanceof PyMatch) return T.match;
  if (v instanceof SeqIter) return v.seq instanceof PyList ? T.listiter : v.seq instanceof PyTuple ? T.tupleiter : T.rangeiter;
  if (v instanceof StrIter) return T.striter;
  if (v instanceof TableIter) return v.owner instanceof PySet ? T.setiter : v.kind === 'keys' ? T.dictkeyiter : v.kind === 'values' ? T.dictvaliter : T.dictitemiter;
  if (v instanceof ReversedIter) return v.seq instanceof PyList ? T.revlist : T.revseq;
  if (v instanceof EnumerateIter) return T.enumerate;
  if (v instanceof ZipIter) return T.zip;
  if (v instanceof PyProperty) return T.property;
  if (v instanceof PyStatic) return T.staticmethod;
  if (v instanceof PyClassMethod) return T.classmethod;
  if (v instanceof PySuper) return T.super;
  if (v instanceof PyEllipsis) return T.ellipsis;
  if (v instanceof PyNotImplemented) return T.notimpl;
  if (v instanceof PyCell) return T.cell;
  if (v instanceof PyCode) return T.code;
  return T.object;
}
export const typeName = (v: Value): string => typeOf(v).name;
export const isSub = (c: PyClass, base: PyClass): boolean => c === base || c.mro.includes(base);

/** Methods of built-in types, keyed "type.method", plus free functions keyed by name or "module.name". */
export const BUILTINS = new Map<string, PyBuiltin>();
export function def(id: string, fn: PyBuiltin['fn'], drain: number[] = []): PyBuiltin {
  const b = new Builtin(id, fn, drain);
  BUILTINS.set(id, b);
  return b;
}
/** Registers a method on a built-in class. */
export function method(c: PyClass, name: string, fn: PyBuiltin['fn'], drain: number[] = []) {
  c.ns.m.set(name, def(`${c.name}.${name}`, fn, drain));
}
