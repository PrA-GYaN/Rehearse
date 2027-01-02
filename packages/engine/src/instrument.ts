/**
 * Wraps the values in a source file, so that a replay can note them. Nothing moves to another line, and the code
 * does the same as before. `total(a + b)` becomes `total(__rehearse(3,(a + b)))`, where 3 is the number of the place.
 */
import { parse } from '@babel/parser'

export interface Site {
  file: string
  /** What the value is for, such as a variable, a field or `total()`. */
  name: string
  kind: 'value' | 'return' | 'test' | 'step'
  line: number
  endLine: number
  start: number
  end: number
  /** The code that this value is the result of. For a `return` that is the whole function. */
  from: number
  to: number
  /** Runs while the file is loaded, not in a function. */
  top: boolean
  /** The names that are used in it. */
  uses: string[]
}

interface Node { type: string; start: number; end: number; loc: { start: { line: number }; end: { line: number } }; [key: string]: any }
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string' && typeof (v as Node).start === 'number'
const childrenOf = (n: Node): Node[] => Object.entries(n).flatMap(([k, v]) => (/comments$/i.test(k) ? [] : Array.isArray(v) ? v.filter(isNode) : isNode(v) ? [v] : []))

const FUNCTION = /Function|^(Object|Class|ClassPrivate)Method$/
/** A function or class would lose its name. The others are not values. */
const NOT_WRAPPED = /Function|^Class|^Spread|^JSX|Placeholder$|^(Super|Import)$/
/** Types are removed before the code runs. These hold code as well. */
const WITH_CODE = /^TS(As|Satisfies|NonNull|Instantiation)Expression$|^TSTypeAssertion$/
/** Node finds the exports of a CommonJS file by reading this code, so it must stay as it is. */
const EXPORTS = /^(module\.exports|exports\b|Object\.definePropert|require\b|__exportStar|__export\b)/

function usedIn(node: Node, out = new Set<string>()): Set<string> {
  if (node.type === 'Identifier') out.add(node.name)
  for (const c of childrenOf(node)) {
    if (c.type.startsWith('TS') && !WITH_CODE.test(c.type)) continue
    if (!node.computed && ((/MemberExpression$/.test(node.type) && c === node.property) || (/^Object(Property|Method)$/.test(node.type) && c === node.key && !node.shorthand))) continue
    usedIn(c, out)
  }
  return out
}

/** `first` is the number of the first place, so that numbers are not used twice. Throws when the file can't be read. */
export function instrument(file: string, text: string, first = 0): { code: string; sites: Site[] } {
  const typed = /\.[cm]?tsx?$/.test(file)
  const root = parse(text, {
    sourceType: 'unambiguous', allowReturnOutsideFunction: true,
    plugins: [...(typed ? ['typescript' as const] : []), ...(/x$|\.[cm]?js$/.test(file) ? ['jsx' as const] : []), 'decorators'],
  }).program as unknown as Node
  const sites: Site[] = []
  const short = (n: Node) => { const t = text.slice(n.start, n.end).replace(/\s+/g, ' '); return t.length > 40 ? `${t.slice(0, 37)}...` : t }
  const add = (n: unknown, kind: Site['kind'], name: string, within: Node | null, top: boolean) => {
    if (!isNode(n) || NOT_WRAPPED.test(n.type)) return
    const range = kind === 'return' && within ? within : n
    sites.push({ file, name, kind, line: n.loc.start.line, endLine: n.loc.end.line, start: n.start, end: n.end, from: range.start, to: range.end, top, uses: [...usedIn(n)] })
  }
  const visit = (n: Node, within: Node | null, called: string) => {
    if (/^(Import|Export(All|Named))Declaration$/.test(n.type) && !n.declaration) return
    if (n.declare || (n.type.startsWith('TS') && !WITH_CODE.test(n.type))) return
    const value = (v: unknown, name: string, kind: Site['kind'] = 'value') => add(v, kind, name, within, within === null)
    switch (n.type) {
      case 'VariableDeclarator': value(n.init, short(n.id)); break
      case 'AssignmentExpression': if (!EXPORTS.test(short(n.left))) value(n.right, short(n.left)); break
      case 'AssignmentPattern': value(n.right, short(n.left)); break
      case 'ClassProperty': case 'ClassPrivateProperty': value(n.value, short(n.key)); break
      case 'ObjectProperty': if (!n.shorthand && !/Pattern$/.test(n.value.type)) value(n.value, short(n.key)); break
      case 'ReturnStatement': value(n.argument, called, 'return'); break
      case 'ArrowFunctionExpression': if (n.body.type !== 'BlockStatement') add(n.body, 'return', called, n, false); break
      case 'ThrowStatement': value(n.argument, 'throw', 'step'); break
      case 'IfStatement': case 'ConditionalExpression': case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': value(n.test, 'condition', 'test'); break
      case 'SwitchStatement': value(n.discriminant, 'switch', 'test'); break
      case 'ExpressionStatement': if (n.expression.type !== 'AssignmentExpression' && !EXPORTS.test(short(n.expression))) value(n.expression, short(n.expression.callee ?? n.expression.argument?.callee ?? n.expression), 'step'); break
      case 'CallExpression': case 'OptionalCallExpression': case 'NewExpression': {
        const name = short(n.callee)
        if (!EXPORTS.test(name)) n.arguments.forEach((a: unknown, i: number) => { value(a, `${name}()${i ? ` argument ${i + 1}` : ''}`) })
      }
    }
    const inside = FUNCTION.test(n.type) ? n : within
    for (const c of childrenOf(n)) {
      // A pattern such as `{ a: b }` names variables. Only its default values are code.
      if (n.type === 'ObjectPattern' && c.type === 'ObjectProperty') { if (c.computed) visit(c.key, inside, called); visit(c.value, inside, called); continue }
      const name = FUNCTION.test(c.type) ? c.id?.name ?? (c.key && short(c.key)) ?? (n.type === 'VariableDeclarator' ? short(n.id) : n.type === 'ObjectProperty' ? short(n.key) : 'inner function') : called
      visit(c, inside, name)
    }
  }
  visit(root, null, 'file')

  const edits = sites.flatMap((s, i) => [
    { at: s.end, order: 0, size: 0, text: '))' },
    { at: s.start, order: 1, size: s.end - s.start, text: `__rehearse(${first + i},(` },
  ]).sort((a, b) => a.at - b.at || a.order - b.order || b.size - a.size)
  let code = '', at = 0
  for (const e of edits) { code += text.slice(at, e.at) + e.text; at = e.at }
  return { code: code + text.slice(at), sites }
}
