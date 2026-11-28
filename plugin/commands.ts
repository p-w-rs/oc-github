import { isAbsolute, join, resolve } from "node:path"

/** One `git` or `gh` invocation inside a shell command. */
export interface Invocation {
  readonly tool: "git" | "gh"
  /** Directory it runs in (after `cd` and `git -C`). */
  readonly cwd: string
  /** `OCG_ACCOUNT=<name>` given for this invocation (or earlier with `export`). */
  readonly account?: string
  /** Arguments after global options, starting with the subcommand. */
  readonly args: string[]
}

/**
 * A shell word: `text` without quotes (expansions as written), `script` as a program receives it (`bash -c`, `eval`;
 * command substitutions replaced by a placeholder), its source, the commands nested in it, and the here-document it ends.
 */
interface Word { text: string; script: string; raw: string; subs: Item[][]; body?: Word }
/** A simple command; `data`: words that are not a command (for/case lists, `[[ ]]`, arithmetic); `input`: the command piped into it. */
interface Simple { words: Word[]; redirs: Token[]; data?: boolean; input?: Simple }
/** A simple command, a function definition, a compound command (run in place), or a subshell. */
type Item = Simple | { fn: string; body: Item[]; subshell: boolean } | { group: Item[] } | Item[]
type Token = { op?: undefined; redir?: undefined; word: Word } | { op: string; redir?: boolean; word?: Word }
/** Work limits for one command: parser steps, recursion, commands walked and function calls. */
interface Budget { steps: number; nest: number; walked: number; calls: number; readonly limit: number }

const MAX_DEPTH = 8, MAX_NEST = 20, MAX_CALLS = 64, MASK = "$_"
const END: Token = { op: "" }
const OPS = [";;&", ";;", ";&", "&&", "||", "|&"]
const RESERVED = new Set(["if", "then", "elif", "else", "fi", "for", "select", "while", "until", "do", "done", "case", "esac", "in", "function", "{", "}", "!", "[[", "]]", "time", "coproc"])
const CLOSE: Record<string, string> = { "{": "}", if: "fi", while: "done", until: "done", for: "done", select: "done" }
const REDIRECT = /(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(<<<|<<-|<<|<&|<>|<|>>|>&|>\||>|&>>|&>)/y
const ARRAY = /[A-Za-z_][A-Za-z0-9_]*(\[[^\]\s;&|<>()'"`]*\])?\+?=/y
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v" }
const limits = (command: string): Budget => ({ steps: 0, nest: 0, walked: 0, calls: 0, limit: Math.min(5_000_000, 100_000 + 50 * command.length) })
const word = (text = ""): Word => ({ text, script: text, raw: text, subs: [] })
const add = (w: Word, text: string, script = text) => { w.text += text; w.script += script }
const is = (t: Token, ...names: string[]) => t.op === undefined && names.includes(t.word.raw)
const isSimple = (item?: Item): item is Simple => !!item && !Array.isArray(item) && "words" in item
const data = (words: Word[]): Simple => ({ words, redirs: [], data: true })

/**
 * A small shell parser: words (quotes, escapes, expansions), operators, redirections and here-documents, compound
 * commands and functions; command substitutions are parsed recursively. Unknown syntax degrades to words, and work is
 * capped by the budget.
 */
class Parser {
  private pos = 0
  private peeked?: Token
  private heredocs: { target: Word; strip: boolean }[] = []
  constructor(private readonly src: string, private readonly budget: Budget, private depth: number) {}

  script(): Item[] { return this.list(() => false) }
  /** An unquoted here-document body: expanded like a double-quoted string. */
  heredoc(): Word { const w = word(); this.double(w, ""); w.raw = this.src; return w }

  peek(): Token {
    if (++this.budget.steps > this.budget.limit) { this.pos = this.src.length; this.peeked = undefined; return END }
    return this.peeked ??= this.lex()
  }
  take(): Token { const t = this.peek(); this.peeked = undefined; return t }

  private list(stop: (t: Token) => boolean): Item[] {
    const items: Item[] = []
    // Where the current and-or list and pipeline part start: pipeline parts and background lists run in subshells.
    let andor = 0, part = 0, piping = false, input: Simple | undefined
    const close = (from: number) => { const run = items.splice(from); if (run.length) items.push(run) }
    for (let t = this.peek(); t.op !== "" && !stop(t); t = this.peek()) {
      if (t.op === "(" || t.op === "((") {
        this.take()
        if (t.op === "((") items.push(data(t.word ? [t.word] : []))
        else if (this.budget.nest < MAX_NEST) items.push(this.until(")"))
        continue
      }
      if (t.op !== undefined && !t.redir) {
        this.take()
        const pipe = t.op === "|" || t.op === "|&", single = items.length - part === 1 ? items[part] : undefined
        if (pipe || piping) close(part)
        if (t.op === "&") close(andor)
        input = pipe && isSimple(single) ? single : undefined
        piping = pipe
        part = items.length
        if (!pipe && t.op !== "&&" && t.op !== "||") andor = part
        continue
      }
      // Reserved words only count where a command starts.
      const reserved = t.op === undefined && RESERVED.has(t.word.raw) ? t.word.raw : ""
      if (!reserved) {
        const found = this.simple()
        if (input && isSimple(found[0])) found[0].input = input
        input = undefined
        items.push(...found)
        continue
      }
      this.take()
      input = undefined
      if (this.budget.nest >= MAX_NEST) continue
      if (reserved === "for" || reserved === "select") items.push({ group: [this.header(), ...this.until("done")] })
      else if (CLOSE[reserved]) items.push({ group: this.until(CLOSE[reserved]!) })
      else if (reserved === "case") items.push({ group: this.cases() })
      else if (reserved === "[[") items.push(this.condition())
      else if (reserved === "time") { while (is(this.peek(), "-p", "--")) this.take() }
      else if (reserved === "coproc") {
        // `coproc NAME { … }` names the coprocess; `coproc cmd args` runs a simple command.
        const first = this.peek()
        if (first.op !== undefined || RESERVED.has(first.word.raw)) continue
        this.take()
        const next = this.peek()
        if (!(next.op === "(" || next.op === "((" || next.op === undefined && RESERVED.has(next.word.raw))) items.push(...this.simple([first.word]))
      }
      else if (reserved === "function") {
        const name = this.peek().op === undefined ? this.take().word!.text : ""
        if (this.peek().op === "(") { this.take(); if (this.peek().op === ")") this.take() }
        items.push(...this.body(name))
      }
    }
    if (piping) close(part)
    return items
  }

  private simple(words: Word[] = []): Item[] {
    const redirs: Token[] = []
    for (let t = this.peek(); ; t = this.peek()) {
      if (t.redir) redirs.push(this.take())
      else if (t.op !== undefined) return [{ words, redirs }]
      else {
        this.take()
        if (!words.length && !redirs.length && this.peek().op === "(") {
          this.take()
          if (this.peek().op === ")") { this.take(); return this.body(t.word.text) }
          return [{ words: [t.word], redirs }, ...(this.budget.nest < MAX_NEST ? [this.until(")")] : [])]
        }
        words.push(t.word)
      }
    }
  }

  /** A function body: `{ … }` or `( … )`; other compound bodies are parsed in place. */
  private body(name: string): Item[] {
    while (this.peek().op === "\n") this.take()
    const t = this.peek(), subshell = t.op === "("
    if (!(subshell || is(t, "{")) || this.budget.nest >= MAX_NEST) return []
    this.take()
    return [{ fn: name, body: this.until(subshell ? ")" : "}"), subshell }]
  }

  /** The commands up to `close` (`)`, or a reserved word such as `}`, `fi` or `done`), which is consumed. */
  private until(close: string): Item[] {
    const stop = (t: Token) => close === ")" ? t.op === ")" : is(t, close)
    this.budget.nest++
    const items = this.list(stop)
    this.budget.nest--
    if (stop(this.peek())) this.take()
    return items
  }

  /** `for`/`select` header: the name and the `in` words are not commands. */
  private header(): Simple {
    const t = this.peek(), words: Word[] = []
    if (t.op === "((") { this.take(); return data(t.word ? [t.word] : []) }
    if (t.op === undefined) this.take()
    while (this.peek().op === "\n") this.take()
    if (is(this.peek(), "in")) {
      this.take()
      for (let next = this.peek(); next.op === undefined; next = this.peek()) { words.push(next.word); this.take() }
    }
    return data(words)
  }

  /** `case word in pattern) list ;; … esac`: the word and the patterns are not commands. */
  private cases(): Item[] {
    const items: Item[] = [], subject = this.peek()
    if (subject.op === undefined) { this.take(); items.push(data([subject.word])) }
    while (this.peek().op === "\n") this.take()
    if (is(this.peek(), "in")) this.take()
    const end = (t: Token) => t.op === ";;" || t.op === ";&" || t.op === ";;&" || is(t, "esac")
    this.budget.nest++
    for (;;) {
      let t = this.peek()
      while (t.op === "\n" || t.op === ";") { this.take(); t = this.peek() }
      if (t.op === "" || is(t, "esac")) { this.take(); break }
      if (t.op === "(") { this.take(); t = this.peek() }
      const patterns: Word[] = []
      for (; t.op === undefined || t.op === "|"; t = this.peek()) { if (t.word) patterns.push(t.word); this.take() }
      items.push(data(patterns))
      if (t.op !== ")") break
      this.take()
      items.push(...this.list(end))
      if (this.peek().op?.startsWith(";")) this.take()
    }
    this.budget.nest--
    return items
  }

  /** `[[ … ]]`: operators and parentheses inside are part of the condition. */
  private condition(): Simple {
    const words: Word[] = []
    for (let open = 0; ; ) {
      const t = this.peek()
      if (t.op === "(") open++
      else if (t.op === ")" && open) open--
      else if (t.op === undefined ? is(t, "]]") : !t.redir && !["&&", "||", "|", "(("].includes(t.op)) { if (t.op === undefined) this.take(); break }
      this.take()
      if (t.word) words.push(t.word)
    }
    return data(words)
  }

  private lex(): Token {
    const s = this.src
    for (;;) {
      const c = s[this.pos]
      if (c === " " || c === "\t") this.pos++
      else if (c === "\\" && s[this.pos + 1] === "\n") this.pos += 2
      else if (c === "#") { const end = s.indexOf("\n", this.pos); this.pos = end < 0 ? s.length : end }
      else break
    }
    const c = s[this.pos]
    if (c === undefined) return END
    if (c === "\n") { this.pos++; this.readHeredocs(); return { op: "\n" } }
    for (const op of OPS) if (s.startsWith(op, this.pos)) { this.pos += op.length; return { op } }
    REDIRECT.lastIndex = this.pos
    const m = REDIRECT.exec(s)
    if (m && !((m[0] === "<" || m[0] === ">") && s[this.pos + 1] === "(")) {
      this.pos += m[0].length
      while (s[this.pos] === " " || s[this.pos] === "\t") this.pos++
      const target = this.readWord()
      if (target && (m[2] === "<<" || m[2] === "<<-")) this.heredocs.push({ target, strip: m[2] === "<<-" })
      return target ? { op: m[0], redir: true, word: target } : { op: m[0], redir: true }
    }
    if (c === ";" || c === "&" || c === "|" || c === ")") { this.pos++; return { op: c } }
    if (c === "(") {
      const end = s[this.pos + 1] === "(" ? this.arithEnd(this.pos + 2) : -1
      if (end < 0) { this.pos++; return { op: "(" } }
      const w = word()
      this.arith(w, this.pos, end)
      return { op: "((", word: w }
    }
    const w = this.readWord()
    if (w) return { word: w }
    this.pos++
    return { op: c }
  }

  private readWord(): Word | undefined {
    const s = this.src, start = this.pos, w = word()
    ARRAY.lastIndex = start
    const array = ARRAY.test(s) ? ARRAY.lastIndex : -1
    while (this.pos < s.length) {
      const c = s[this.pos]!, next = s[this.pos + 1]
      if (c === "(") {
        if (this.pos === array) this.array(w)
        // extglob patterns such as `@(a|b)`; `!(…)` at the start of a word stays a negated subshell.
        else if (this.pos > start && "*?@+!".includes(s[this.pos - 1]!) && !(this.pos - start === 1 && s[start] === "!")) {
          const from = this.pos++
          this.skip()
          add(w, s.slice(from, this.pos))
        }
        else break
      }
      else if (" \t\n;&|)".includes(c) || (c === "<" || c === ">") && next !== "(") break
      else if (c === "<" || c === ">") { const from = this.pos; this.pos += 2; this.nested(w); add(w, s.slice(from, this.pos), MASK) }
      else if (c === "\\") { if (next !== "\n") add(w, next ?? c); this.pos = Math.min(this.pos + 2, s.length) }
      else if (c === "'") {
        const end = s.indexOf("'", this.pos + 1), stop = end < 0 ? s.length : end
        add(w, s.slice(this.pos + 1, stop))
        this.pos = Math.min(stop + 1, s.length)
      }
      else if (c === '"') { this.pos++; this.double(w, '"') }
      else if (c === "$") this.dollar(w, false)
      else if (c === "`") this.backtick(w, false)
      else { add(w, c); this.pos++ }
    }
    if (this.pos === start) return undefined
    w.raw = s.slice(start, this.pos)
    return w
  }

  /** Inside double quotes (`end` = `"`) or an unquoted here-document (`end` = ""). */
  private double(w: Word, end: string) {
    const s = this.src
    while (this.pos < s.length) {
      const c = s[this.pos]!
      if (c === end) { this.pos++; return }
      if (c === "\\" && this.pos + 1 < s.length && `$\`\\\n${end}`.includes(s[this.pos + 1]!)) {
        if (s[this.pos + 1] !== "\n") add(w, s[this.pos + 1]!)
        this.pos += 2
      }
      else if (c === "$") this.dollar(w, true)
      else if (c === "`") this.backtick(w, true)
      else { add(w, c); this.pos++ }
    }
  }

  private dollar(w: Word, quoted: boolean) {
    const s = this.src, start = this.pos, next = s[start + 1], subs = w.subs.length
    if (next === "(") {
      const end = s[start + 2] === "(" ? this.arithEnd(start + 3) : -1
      if (end >= 0) return this.arith(w, start, end)
      this.pos += 2
      this.nested(w)
      return add(w, s.slice(start, this.pos), MASK)
    }
    if (next === "{") { this.pos += 2; this.param(w, quoted); return add(w, s.slice(start, this.pos), w.subs.length > subs ? MASK : undefined) }
    if (next === "'" && !quoted) {
      let text = ""
      for (this.pos += 2; this.pos < s.length && s[this.pos] !== "'"; this.pos++) {
        const c = s[this.pos]!
        if (c === "\\" && this.pos + 1 < s.length) { const e = s[++this.pos]!; text += ESCAPES[e] ?? (`\\'"?`.includes(e) ? e : c + e) }
        else text += c
      }
      this.pos = Math.min(this.pos + 1, s.length)
      return add(w, text)
    }
    if (next === '"' && !quoted) { this.pos += 2; return this.double(w, '"') }
    add(w, "$")
    this.pos++
  }

  /** `$(( … ))` or `(( … ))` from `start` to the closing `))` at `end`: not a command, but may contain substitutions. */
  private arith(w: Word, start: number, end: number) {
    const s = this.src, inner = word()
    this.pos = start + (s[start] === "$" ? 3 : 2)
    if (this.budget.nest < MAX_NEST) {
      this.budget.nest++
      while (this.pos < end) {
        const c = s[this.pos]
        if (c === "$") this.dollar(inner, true)
        else if (c === "`") this.backtick(inner, true)
        else this.pos += c === "\\" ? 2 : 1
      }
      this.budget.nest--
    }
    this.pos = Math.min(Math.max(this.pos, end + 2), s.length)
    w.subs.push(...inner.subs)
    add(w, s.slice(start, this.pos), inner.subs.length ? MASK : undefined)
  }

  /** The closing `))` of an arithmetic expression starting at `from`, or -1 (then it is a subshell in a substitution). */
  private arithEnd(from: number): number {
    const s = this.src
    for (let open = 0, i = from; i < s.length; i++) {
      if (++this.budget.steps > this.budget.limit) return -1
      const c = s[i]
      if (c === "\\") i++
      else if (c === "'" || c === '"') { const e = s.indexOf(c, i + 1); if (e < 0) return -1; i = e }
      else if (c === "(") open++
      else if (c === ")") { if (open) open--; else return s[i + 1] === ")" ? i : -1 }
    }
    return -1
  }

  /** After `$(`, `<(` or `>(`: the commands up to the matching `)`. */
  private nested(w: Word) {
    if (this.depth >= MAX_DEPTH || this.budget.nest >= MAX_NEST) return this.skip()
    this.depth++; this.budget.nest++
    const items = this.list(t => t.op === ")")
    this.depth--; this.budget.nest--
    this.peeked = undefined
    w.subs.push(items)
  }

  /** Past the `)` matching an already consumed `(`, without parsing (beyond the depth limit). */
  private skip() {
    const s = this.src
    for (let open = 1; this.pos < s.length && open; ) {
      if (++this.budget.steps > this.budget.limit) { this.pos = s.length; return }
      const c = s[this.pos++]
      if (c === "\\") this.pos++
      else if (c === "'") { const e = s.indexOf("'", this.pos); this.pos = e < 0 ? s.length : e + 1 }
      else if (c === '"') { while (this.pos < s.length && s[this.pos] !== '"') this.pos += s[this.pos] === "\\" ? 2 : 1; this.pos++ }
      else if (c === "(") open++
      else if (c === ")") open--
    }
    this.pos = Math.min(this.pos, s.length)
  }

  /** After `${`: up to the matching `}`, keeping command substitutions inside (`${x:-$(gh …)}`). */
  private param(w: Word, quoted: boolean) {
    const s = this.src
    if (this.budget.nest >= MAX_NEST) { const e = s.indexOf("}", this.pos); this.pos = e < 0 ? s.length : e + 1; return }
    const inner = word()
    this.budget.nest++
    while (this.pos < s.length) {
      const c = s[this.pos]
      if (c === "}") { this.pos++; break }
      if (c === "\\") this.pos += 2
      else if (c === "'" && !quoted) { const e = s.indexOf("'", this.pos + 1); this.pos = e < 0 ? s.length : e + 1 }
      else if (c === '"') { this.pos++; this.double(inner, '"') }
      else if (c === "$") this.dollar(inner, true)
      else if (c === "`") this.backtick(inner, true)
      else this.pos++
    }
    this.budget.nest--
    this.pos = Math.min(this.pos, s.length)
    w.subs.push(...inner.subs)
  }

  /** Backquotes: the text up to the closing backquote (with `\$`, `` \` `` and `\\` unescaped) is parsed separately. */
  private backtick(w: Word, quoted: boolean) {
    const s = this.src, start = this.pos++
    let body = ""
    while (this.pos < s.length && s[this.pos] !== "`") {
      const c = s[this.pos]!, n = s[this.pos + 1]
      if (c === "\\" && n !== undefined) { body += n === "$" || n === "`" || n === "\\" || (quoted && n === '"') ? n : c + n; this.pos += 2 }
      else { body += c; this.pos++ }
    }
    this.pos = Math.min(this.pos + 1, s.length)
    add(w, s.slice(start, this.pos), MASK)
    if (this.depth < MAX_DEPTH) w.subs.push(new Parser(body, this.budget, this.depth + 1).script())
  }

  /** `name=( … )`: array elements are words, not commands. */
  private array(w: Word) {
    const start = this.pos++, subs = w.subs.length
    if (this.budget.nest >= MAX_NEST) this.skip()
    else {
      this.budget.nest++
      for (let t = this.lex(); t.op !== ")" && t.op !== ""; t = this.lex()) {
        if (++this.budget.steps > this.budget.limit) { this.pos = this.src.length; break }
        if (t.word) w.subs.push(...t.word.subs)
      }
      this.budget.nest--
    }
    add(w, this.src.slice(start, this.pos), w.subs.length > subs ? MASK : undefined)
  }

  /** Here-document bodies start after the newline that ends their command line. */
  private readHeredocs() {
    const s = this.src
    for (const { target, strip } of this.heredocs.splice(0)) {
      let body = ""
      while (this.pos < s.length) {
        const eol = s.indexOf("\n", this.pos), stop = eol < 0 ? s.length : eol
        const line = strip ? s.slice(this.pos, stop).replace(/^\t+/, "") : s.slice(this.pos, stop)
        this.pos = Math.min(stop + 1, s.length)
        if (line === target.text) break
        body += line + "\n"
      }
      target.body = /['"\\]/.test(target.raw) || this.depth >= MAX_DEPTH ? word(body) : new Parser(body, this.budget, this.depth + 1).heredoc()
    }
  }
}

/** Top-level tokens: words (quotes removed, expansions such as `$(…)` as written) and operators (a redirection is followed by its target). */
export function tokenize(command: string): string[] {
  const parser = new Parser(command, limits(command), 0), tokens: string[] = []
  try {
    for (let t = parser.take(); t.op !== ""; t = parser.take()) {
      if (t.op === undefined || t.op === "((") tokens.push(t.word!.text)
      else tokens.push(t.op, ...(t.word ? [t.word.text] : []))
    }
  } catch { /* unknown syntax degrades to the tokens so far */ }
  return tokens
}

interface Fn { readonly body: Item[]; readonly subshell: boolean; called: boolean }
/**
 * Shell state that subshells copy: directory, exported account, directory stack, functions, positional parameters, and
 * inside a function whether it declared its own (`local`) account.
 */
interface Scope { dir: string; exported?: string; previous?: string; stack: string[]; functions: Map<string, Fn>; params?: string[]; local?: boolean }
interface Walk {
  readonly home: string; readonly budget: Budget; readonly depth: number; readonly out: Invocation[]; readonly seen: Set<string>
  readonly defined: { fn: Fn; scope: Scope }[]; readonly calling: Set<Fn>
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/
const POSITIONAL = /^"?\$(?:\{([1-9@*])\}|([1-9@*]))"?$/
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"])
const DECLARE = new Set(["export", "declare", "typeset", "local", "readonly"])
/** Programs that run their remaining arguments as a command: [short options taking a value, long ones, operands before the command]. */
const WRAPPERS = new Map<string, [string, string[], number?]>(Object.entries({
  env: ["uCPSa", ["--unset", "--chdir", "--split-string", "--argv0"]],
  sudo: ["ugCDhpUrtTR", ["--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--other-user", "--role", "--type", "--command-timeout", "--chroot"]],
  doas: ["uC", []],
  exec: ["a", []],
  time: ["fo", ["--format", "--output"]],
  timeout: ["sk", ["--signal", "--kill-after"], 1],
  nice: ["n", ["--adjustment"]],
  ionice: ["cnpPu", ["--class", "--classdata", "--pid", "--pgid", "--uid"]],
  stdbuf: ["ioe", ["--input", "--output", "--error"]],
  caffeinate: ["tw", []],
  xargs: ["aEdIJLnPRsS", ["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]],
  command: ["", []], builtin: ["", []], nohup: ["", []], chronic: ["", []], unbuffer: ["", []], setsid: ["", []], noglob: ["", []], nocorrect: ["", []],
}))
// GNU coreutils/findutils as installed by Homebrew on macOS.
for (const name of ["timeout", "nice", "stdbuf", "xargs"]) WRAPPERS.set(`g${name}`, WRAPPERS.get(name)!)
/** `pixi run` and `pixi exec` run their remaining arguments as a command: [short options taking a value, long ones]. */
const PIXI_RUN: [string, string[]] = ["empsw", ["--environment", "--platform", "--manifest-path", "--workspace", "--script", "--config-file", "--auth-file", "--concurrent-downloads", "--concurrent-solves", "--pinning-strategy", "--pypi-keyring-provider", "--tls-root-certs", "--color"]]
const PIXI_EXEC: [string, string[]] = ["swcp", ["--spec", "--with", "--channel", "--platform", "--auth-file", "--concurrent-downloads", "--concurrent-solves", "--pinning-strategy", "--pypi-keyring-provider", "--tls-root-certs", "--color"]]
/**
 * Programs that take a command in less regular ways: `pixi run|exec`, `flock <file> cmd…` / `flock <file> -c '…'`,
 * `su -c '…'` / `runuser -u user cmd…`, `script -c '…'` (util-linux) and `script <file> cmd…` (BSD and macOS).
 * Returns the command's words, a command string for a new shell, or undefined when there is none.
 */
function wrapped(words: readonly Word[]): { words: Word[] } | { script: string } | undefined {
  const base = program(words[0])
  if (base === "pixi") {
    let index = options(words, 1, "", ["--color"])
    const sub = words[index]?.text
    if (sub !== "run" && sub !== "exec") return undefined
    let script = false
    index = options(words, index + 1, ...(sub === "run" ? PIXI_RUN : PIXI_EXEC), option => { if (option === "--script" || option === "-s" && sub === "run") script = true })
    return script ? undefined : { words: words.slice(index) }
  }
  if (base === "flock") {
    const index = options(words, 1, "wE", ["--wait", "--timeout", "--conflict-exit-code"])
    const next = words[index + 1]?.text
    if (next === "-c" || next === "--command") return words[index + 2] ? { script: words[index + 2]!.script } : undefined
    return { words: words.slice(index + 1) }
  }
  if (base === "su" || base === "runuser") {
    let user = false
    for (let i = 1; i < words.length; i++) {
      const t = words[i]!.text
      if (t === "--") return base === "runuser" && user ? { words: words.slice(i + 1) } : undefined
      if (t.startsWith("--")) {
        const long = /^--(command|session-command)(?:=([\s\S]*))?$/.exec(t)
        if (long) return long[2] !== undefined ? { script: long[2] } : words[i + 1] ? { script: words[i + 1]!.script } : undefined
        if (/^--user(=|$)/.test(t)) user = true
        if (/^--(group|supp-group|shell|whitelist-environment|user)$/.test(t)) i++
        continue
      }
      if (/^-[A-Za-z]+$/.test(t)) {
        for (let k = 1; k < t.length; k++) {
          if (t[k] === "c") return k + 1 < t.length ? { script: t.slice(k + 1) } : words[i + 1] ? { script: words[i + 1]!.script } : undefined
          if (t[k] === "u") user = true
          if ("gGswu".includes(t[k]!)) { if (k + 1 === t.length) i++; break }
        }
        continue
      }
      // `runuser -u <user> cmd …` runs the command directly; su's other words are the user and its shell's arguments.
      if (base === "runuser" && user) return { words: words.slice(i) }
    }
    return undefined
  }
  if (base === "script") {
    for (let i = 1; i < words.length; i++) {
      const t = words[i]!.text
      if (t === "--") break
      const long = /^--command(?:=([\s\S]*))?$/.exec(t)
      if (long) return long[1] !== undefined ? { script: long[1] } : words[i + 1] ? { script: words[i + 1]!.script } : undefined
      if (/^-[A-Za-z]*c$/.test(t)) return words[i + 1] ? { script: words[i + 1]!.script } : undefined
    }
    // BSD: script [-adeFkpqr] [-t time] [-T fmt] [file [command …]]
    const index = options(words, 1, "tT", [])
    return index + 1 < words.length ? { words: words.slice(index + 1) } : undefined
  }
  return undefined
}
const program = (w?: Word) => w ? w.text.slice(w.text.lastIndexOf("/") + 1) : ""
const copy = (scope: Scope, exported = scope.exported): Scope => ({ ...scope, exported, stack: [...scope.stack], functions: new Map(scope.functions) })
/** `"$@"`, `$1`, `"repos/$1"` … inside a function or `bash -c` get the arguments they were called with. */
const expand = (words: Word[], params?: readonly string[]) => !params ? words : words.flatMap(w => {
  const m = POSITIONAL.exec(w.raw), p = m?.[1] ?? m?.[2]
  if (!p) {
    if (/['\\]/.test(w.raw) || !/\$\{?[1-9]/.test(w.text)) return [w]
    const fill = (text: string) => text.replace(/\$(?:\{([1-9])\}|([1-9]))/g, (_, a?: string, b?: string) => params[+(a ?? b!) - 1] ?? "")
    return [{ ...w, text: fill(w.text), script: fill(w.script) }]
  }
  const values = p === "@" || p === "*" ? params : params.slice(+p - 1, +p)
  return (values.length || p === "@" || p === "*" || w.raw[0] !== '"' ? values : [""]).map(text => word(text))
})
const expandHome = (path: string, home: string) => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, () => home)
const at = (cwd: string, path: string, home: string) => { const p = expandHome(path, home); return isAbsolute(p) ? p : resolve(cwd, p) }

/** Skips options from `index` (`short` letters and `long` names take a value, attached or as the next word; `--` ends them). */
function options(words: readonly Word[], index: number, short: string, long: readonly string[], value?: (option: string, value: string) => void): number {
  while (index < words.length) {
    const t = words[index]!.text
    if (t === "--") return index + 1
    if (t.length < 2 || t[0] !== "-") return index
    index++
    if (t.startsWith("--")) {
      const eq = t.indexOf("="), name = eq < 0 ? t : t.slice(0, eq)
      const v = !long.includes(name) ? undefined : eq < 0 ? words[index++]?.text : t.slice(eq + 1)
      if (v !== undefined) value?.(name, v)
      continue
    }
    for (let k = 1; k < t.length; k++) {
      if (!short.includes(t[k]!)) continue
      const v = k + 1 < t.length ? t.slice(k + 1) : words[index++]?.text
      if (v !== undefined) value?.(`-${t[k]}`, v)
      break
    }
  }
  return Math.min(index, words.length)
}

/**
 * Finds git/gh invocations (each distinct one once), following `cd`/`pushd`/`popd`, `git -C`, `OCG_ACCOUNT=...` (also
 * with `export`) and `VAR=... git ...`, also inside `$(…)`, backquotes, `<(…)`, functions, compound commands,
 * `bash -c '…'`, `eval` and wrappers such as `env`, `sudo`, `timeout` or `xargs`. Substitutions, subshells and `bash -c`
 * start with the directory and account in effect where they appear (a command's own `OCG_ACCOUNT=` included); their
 * `cd` and `export` stay inside.
 */
export function invocations(command: string, cwd: string, home: string): Invocation[] {
  const budget = limits(command), w: Walk = { home, budget, depth: 0, out: [], seen: new Set(), defined: [], calling: new Set() }
  try {
    walk(new Parser(command, budget, 0).script(), { dir: cwd, stack: [], functions: new Map() }, w)
    // Functions not called directly may still run (e.g. from a trap or through a variable): their commands count too.
    for (const { fn, scope } of w.defined) if (!fn.called) call(fn, scope.exported, scope, w)
  } catch { /* unknown syntax degrades to what was found so far */ }
  return w.out
}

function walk(items: readonly Item[], scope: Scope, w: Walk): void {
  for (const item of items) {
    if (++w.budget.walked > w.budget.limit) return
    if (Array.isArray(item)) { walk(item, copy(scope), w); continue }
    if ("group" in item) { walk(item.group, scope, w); continue }
    if ("fn" in item) {
      const fn: Fn = { body: item.body, subshell: item.subshell, called: false }
      scope.functions.set(item.fn, fn)
      w.defined.push({ fn, scope: copy(scope) })
      continue
    }
    let index = 0, account = scope.exported
    for (; !item.data && index < item.words.length; index++) {
      const { raw, text } = item.words[index]!, m = ASSIGNMENT.exec(raw)
      if (!m) break
      if (m[1] === "OCG_ACCOUNT" && !m[2] && !m[3]) account = text.slice(text.indexOf("=") + 1)
    }
    // Substitutions run first, in a subshell.
    const inner = { ...w, depth: w.depth + 1 }
    for (const word of [...item.words, ...item.redirs.flatMap(r => r.word ?? [])]) {
      for (const sub of [...word.subs, ...word.body?.subs ?? []]) walk(sub, copy(scope, account), inner)
    }
    if (item.data) continue
    const words = expand(item.words.slice(index), scope.params), fn = scope.functions.get(words[0]?.text ?? "")
    // A bare `OCG_ACCOUNT=<name>` applies to the commands after it.
    if (!words.length) { if (index) scope.exported = account }
    else if (fn && !w.calling.has(fn) && w.budget.calls++ < MAX_CALLS) call(fn, account, scope, w, words.slice(1).map(arg => arg.text))
    else run(words, item, account, scope, w)
  }
}

/** A function call: the body runs in the current shell (a subshell for `f() ( … )`) with the call's account and arguments. */
function call(fn: Fn, account: string | undefined, scope: Scope, w: Walk, params?: string[]): void {
  fn.called = true
  w.calling.add(fn)
  if (fn.subshell) walk(fn.body, { ...copy(scope, account), params, local: false }, w)
  else within(scope, account, params, () => walk(fn.body, scope, w), true)
  w.calling.delete(fn)
}

/** Runs `body` in the current shell with a command's own account and arguments; an `export` inside (not `local`) stays. */
function within(scope: Scope, account: string | undefined, params: string[] | undefined, body: () => void, fn = false): void {
  const before = scope.exported, outer = scope.params, local = scope.local
  scope.exported = account
  scope.params = params
  if (fn) scope.local = false
  body()
  if (scope.exported === account || scope.local) scope.exported = before
  scope.params = outer
  if (fn) scope.local = local
}

function run(words: Word[], item: Simple, account: string | undefined, scope: Scope, w: Walk, here = scope.dir): void {
  for (;;) {
    const spec = WRAPPERS.get(program(words[0]))
    if (!spec) {
      const inner = wrapped(words)
      if (!inner) break
      // `flock … -c '…'`, `su -c '…'` and `script -c '…'` run the string in a new shell.
      if ("script" in inner) { nested(inner.script, { dir: here, exported: account, stack: [], functions: new Map() }, w); return }
      words = inner.words
      let index = 0
      for (; index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!.text); index++) {
        if (words[index]!.text.startsWith("OCG_ACCOUNT=")) account = words[index]!.text.slice(12)
      }
      words = words.slice(index)
      continue
    }
    const base = program(words[0]), split: Word[] = []
    let index = options(words, 1, spec[0], spec[1], (option, value) => {
      if (option === "--chdir" || option === (base === "env" ? "-C" : base === "sudo" ? "-D" : "")) here = at(here, value, w.home)
      if ((option === "-u" || option === "--unset") && base === "env" && value === "OCG_ACCOUNT") account = undefined
      // `env -S 'git push'` splits its argument into words.
      if ((option === "-S" || option === "--split-string") && base === "env") split.push(...value.split(/[ \t\n]+/).filter(Boolean).map(text => word(text)))
    }) + (spec[2] ?? 0)
    // `command -v git` only looks the program up.
    if (base === "command" && words.slice(1, index).some(o => /^-[a-zA-Z]*[vV]/.test(o.text))) return
    if (base === "env" && words[index]?.text === "-") index++
    words = [...split, ...words.slice(index)]
    for (index = 0; index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!.text); index++) {
      if (words[index]!.text.startsWith("OCG_ACCOUNT=")) account = words[index]!.text.slice(12)
    }
    words = words.slice(index)
  }
  const [first, ...args] = words, base = program(first)
  if (base === "git" || base === "gh") {
    const rest = args.map(arg => arg.text)
    let where = here
    if (base === "git") {
      // Global options before the subcommand.
      while (rest.length && rest[0]!.startsWith("-")) {
        const option = rest.shift()!
        if (option === "-C" && rest.length) where = at(where, rest.shift()!, w.home)
        else if (["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"].includes(option) && rest.length) rest.shift()
      }
    }
    const key = JSON.stringify([base, where, account, rest])
    if (!w.seen.has(key)) { w.seen.add(key); w.out.push({ tool: base, cwd: where, ...(account !== undefined && { account }), args: rest }) }
  }
  else if (base === "cd" || base === "pushd" || base === "popd") move(base, args, scope, w.home)
  else if (DECLARE.has(base)) {
    for (const { text } of args) {
      if (!text.startsWith("OCG_ACCOUNT=")) continue
      scope.exported = text.slice(12)
      // In a function, `local`, `declare` and `typeset` (without -g) are local to it.
      if (scope.local === false && (base === "local" || base !== "export" && base !== "readonly" && !args.some(arg => /^-[a-zA-Z]*g/.test(arg.text)))) scope.local = true
    }
  }
  else if (base === "unset") { if (args.some(arg => arg.text === "OCG_ACCOUNT")) scope.exported = undefined }
  else if (base === "eval") within(scope, account, scope.params, () => nested(args.map(arg => arg.script).join(" "), scope, w))
  else if (base === "trap") {
    const i = args[0]?.text === "--" ? 1 : 0
    if (args.length > i + 1 && !args[i]!.text.startsWith("-")) nested(args[i]!.script, copy(scope, account), w)
  }
  else if (base === "watch") nested(args.slice(options(args, 0, "nq", ["--interval", "--equexit"])).map(arg => arg.script).join(" "), copy(scope, account), w)
  else if (SHELLS.has(base)) shell(args, item, { dir: here, exported: account, stack: [], functions: new Map() }, w)
  else if (base === "find" && w.depth < MAX_DEPTH) {
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]!.text)) continue
      let end = i + 1
      while (end < args.length && args[end]!.text !== ";" && args[end]!.text !== "+") end++
      run(args.slice(i + 1, end), { words: [], redirs: [] }, account, copy(scope), { ...w, depth: w.depth + 1 }, here)
      i = end
    }
  }
}

function move(base: string, args: readonly Word[], scope: Scope, home: string): void {
  const target = args[options(args, 0, "", [])]?.text, from = scope.dir
  if (base === "popd") scope.dir = scope.stack.pop() ?? from
  else if (target === undefined) { if (base === "cd") scope.dir = home }
  else if (target === "-") scope.dir = scope.previous ?? from
  else if (base === "cd" || !/^[-+]\d+$/.test(target)) { if (base === "pushd") scope.stack.push(from); scope.dir = at(from, target, home) }
  if (scope.dir !== from) scope.previous = from
}

/** The text a here-document or here-string feeds to a command. */
function fed(redirs: readonly Token[]): string | undefined {
  const input = redirs.find(r => r.word && /^0?<<[-<]?$/.test(r.op ?? ""))
  return input?.op?.endsWith("<<<") ? input.word?.script : input?.word?.body?.script
}

/** What `cat <<EOF`, `echo` or `printf` writes into a pipe, as far as it is literal. */
function output(input: Simple): string | undefined {
  const [first, ...args] = input.words, base = program(first)
  let index = 0
  if (base === "cat") return args.every(arg => arg.text === "-") ? fed(input.redirs) : undefined
  if (base === "echo") while (index < args.length && /^-[neE]+$/.test(args[index]!.text)) index++
  else if (base !== "printf" || !args.length) return undefined
  else if (args[0]!.text.includes("%")) index = 1
  return args.slice(index).map(arg => arg.script).join(base === "echo" ? " " : "\n").replace(/\\n/g, "\n")
}

/** `bash -c <string> [$0 args]`, or a shell reading its commands from a here-document, here-string or pipe. */
function shell(args: readonly Word[], item: Simple, scope: Scope, w: Walk): void {
  let command = false, stdin = false, index = 0
  for (; index < args.length; index++) {
    const t = args[index]!.text
    if (t === "-" || t === "--") { stdin ||= t === "-"; index++; break }
    if (t === "--rcfile" || t === "--init-file") index++
    else if (!t.startsWith("--")) {
      if (!/^[-+][A-Za-z]+$/.test(t)) break
      if (t[0] === "-") { command ||= t.includes("c"); stdin ||= t.includes("s") }
      if (/[oO]/.test(t)) index++
    }
  }
  let script: string | undefined, params: string[] | undefined
  if (command) { script = args[index]?.script; params = args.slice(index + 2).map(arg => arg.text) }
  else if (stdin || index >= args.length) { script = fed(item.redirs) ?? (item.input && output(item.input)); params = args.slice(index).map(arg => arg.text) }
  if (script !== undefined) nested(script, { ...scope, params }, w)
}

function nested(script: string, scope: Scope, w: Walk): void {
  if (w.depth < MAX_DEPTH) walk(new Parser(script, w.budget, w.depth + 1).script(), scope, { ...w, depth: w.depth + 1 })
}

export interface RepoRef { readonly host: string; readonly owner: string; readonly repo?: string }

/** Parses GitHub-style URLs: https://host/owner/repo(.git), git@host:owner/repo, ssh://git@host[:port]/owner/repo. */
export function parseRemote(url: string): RepoRef | undefined {
  // For http(s) the port is part of the host's identity (Enterprise on a custom port); for ssh it is only the ssh port.
  let match = /^(?:https?|git):\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)\/([^/]+)(?:\/([^/?#]+?))?(?:\.git)?\/?(?:[?#].*)?$/.exec(url)
  if (!match) match = /^ssh:\/\/[^@/]+@([^/:]+)(?::\d+)?\/([^/]+)(?:\/([^/]+?))?(?:\.git)?\/?$/.exec(url)
  if (!match) match = /^[A-Za-z0-9._-]+@([^:/]+):\/?([^/]+)(?:\/([^/]+?))?(?:\.git)?\/?$/.exec(url)
  if (!match) return undefined
  return { host: match[1]!.toLowerCase(), owner: match[2]!, ...(match[3] && { repo: match[3] }) }
}

/** A value the shell fills in only when the command runs (`$OWNER`, `` `cmd` ``): its text is not the real value. */
export const unexpanded = (value: string | undefined): boolean => !!value && /[$`]/.test(value)

/** What is known of a repo before the command runs: an owner (or repo, or host) like `$OWNER` is unknown. */
export function known(ref: Partial<RepoRef> | undefined): Partial<RepoRef> | undefined {
  if (!ref) return undefined
  const host = ref.host && !unexpanded(ref.host) ? ref.host : undefined
  if (!ref.owner || unexpanded(ref.owner)) return host ? { host } : {}
  return { ...(host && { host }), owner: ref.owner, ...(ref.repo && !unexpanded(ref.repo) && { repo: ref.repo }) }
}

/** `owner/repo` or `HOST/owner/repo` as gh accepts them. */
export function parseRepoArg(value: string, defaultHost: string | undefined): RepoRef | undefined {
  if (/^[a-z]+:\/\/|@/.test(value)) return parseRemote(value)
  const parts = value.split("/")
  if (parts.length === 2 && parts[0] && parts[1]) return { ...(defaultHost && { host: defaultHost }), owner: parts[0], repo: parts[1].replace(/\.git$/, "") } as RepoRef
  if (parts.length === 3 && parts.every(Boolean)) return { host: parts[0]!.toLowerCase(), owner: parts[1]!, repo: parts[2]!.replace(/\.git$/, "") }
  return undefined
}

const value = (args: readonly string[], ...names: string[]) => {
  for (const [index, arg] of args.entries()) {
    for (const name of names) {
      if (arg === name && index + 1 < args.length) return args[index + 1]
      if (name.startsWith("--") && arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
    }
  }
  return undefined
}
/** Positional arguments, skipping options (and the values of options known to take one). */
function positionals(args: readonly string[], valued: readonly string[] = []): string[] {
  const result: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") { result.push(...args.slice(index + 1)); break }
    if (arg.startsWith("-")) { if (valued.includes(arg)) index++; continue }
    result.push(arg)
  }
  return result
}

export const GIT_NETWORK = new Set(["clone", "fetch", "pull", "push", "ls-remote", "submodule", "remote"])
export const GIT_IDENTITY = new Set(["commit", "merge", "rebase", "cherry-pick", "revert", "am", "tag", "stash", "notes", "pull"])

/** What a git invocation needs: which remote (or URL) it talks to, and the capabilities. */
export interface GitNeed {
  readonly network: boolean
  readonly identity: boolean
  /** `remote:<name>` to look up in the repo, or `url:<url>`. */
  readonly target?: string
  readonly capabilities: string[]
  /** Branches pushed to (to compare with the default branch). `HEAD` means the current branch. */
  readonly pushTo?: string[]
}

export function gitNeed(args: readonly string[]): GitNeed | undefined {
  const sub = args[0]
  if (!sub) return undefined
  const rest = args.slice(1)
  const network = GIT_NETWORK.has(sub)
  const identity = GIT_IDENTITY.has(sub)
  if (!network && !identity) return undefined
  switch (sub) {
    case "clone": {
      const [url] = positionals(rest, ["-o", "--origin", "-b", "--branch", "--depth", "-c", "--config", "--reference", "-j", "--jobs", "--filter", "-u", "--upload-pack", "--template", "--separate-git-dir", "--shallow-since", "--shallow-exclude"])
      return { network, identity, ...(url && { target: `url:${url}` }), capabilities: ["read"] }
    }
    case "fetch": case "pull": case "ls-remote": {
      const [remote] = positionals(rest, ["--depth", "-j", "--jobs", "--upload-pack", "-o", "--server-option", "--shallow-since", "--shallow-exclude", "--refmap", "--recurse-submodules-default", "-s", "--strategy", "-X", "--strategy-option"])
      return { network, identity, target: remote ? (remote.includes(":") || remote.includes("/") ? `url:${remote}` : `remote:${remote}`) : "remote:", capabilities: ["read"] }
    }
    case "push": {
      const pos = positionals(rest, ["-o", "--push-option", "--repo", "--receive-pack", "--exec"])
      const repo = value(rest, "--repo")
      const remote = repo ?? pos[0]
      const refspecs = repo ? pos : pos.slice(1)
      const capabilities = new Set<string>(["push"])
      if (rest.some(arg => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|--mirror)$/.test(arg) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg) && !arg.startsWith("--"))) capabilities.add("force-push")
      const deleting = rest.includes("--delete") || rest.includes("-d")
      const pushTo: string[] = []
      if (!refspecs.length && !rest.some(arg => ["--all", "--mirror", "--tags", "--branches"].includes(arg))) pushTo.push("HEAD")
      for (const spec of refspecs) {
        if (spec.startsWith("+")) capabilities.add("force-push")
        const clean = spec.replace(/^\+/, "")
        const dst = clean.includes(":") ? clean.slice(clean.indexOf(":") + 1) : clean
        if ((clean.startsWith(":") || deleting) && dst) { capabilities.add("delete-branch"); pushTo.push(dst); continue }
        pushTo.push(dst === "HEAD" || dst === "" ? "HEAD" : dst.replace(/^refs\/heads\//, ""))
      }
      if (rest.includes("--all") || rest.includes("--mirror") || rest.includes("--branches")) pushTo.push("*")
      return { network, identity, target: remote ? (remote.includes(":") || remote.includes("/") ? `url:${remote}` : `remote:${remote}`) : "remote:", capabilities: [...capabilities], pushTo }
    }
    case "submodule": return rest[0] === "update" || rest[0] === "sync" || rest.includes("--remote") ? { network, identity: false, target: "remote:", capabilities: ["read"] } : undefined
    case "remote": return rest[0] === "update" || rest[0] === "show" || rest[0] === "prune" ? { network, identity: false, target: rest[1] && rest[0] !== "update" ? `remote:${rest[1]}` : "remote:", capabilities: ["read"] } : undefined
    default: return { network: false, identity: true, capabilities: [] }
  }
}

/** What a gh invocation needs. */
export interface GhNeed {
  readonly capability: string
  /** Explicit repo/owner from the arguments; otherwise gh uses the current repo. */
  readonly target?: { repo?: string; owner?: string; host?: string }
  /** Uses the current directory's repo when no target is given. */
  readonly usesRepo: boolean
  /** gh commands the plugin leaves alone (e.g. `gh auth`). */
  readonly skip?: boolean
}

const READ_SUBS = new Set(["list", "view", "status", "diff", "checks", "download", "watch", "browse", "ls"])
const GROUPS: Record<string, Record<string, string> & { "*": string }> = {
  pr: { "*": "pr", merge: "pr-merge", review: "review", checkout: "read" },
  issue: { "*": "issues" },
  label: { "*": "issues" },
  project: { "*": "issues" },
  release: { "*": "releases" },
  run: { "*": "actions" },
  workflow: { "*": "actions" },
  cache: { "*": "actions" },
  repo: { "*": "repo-settings", create: "repo-create", fork: "repo-create", delete: "repo-delete", clone: "read", sync: "push", "set-default": "read" },
  secret: { "*": "secrets", list: "secrets" },
  variable: { "*": "secrets", list: "secrets" },
  gist: { "*": "gists" },
  "ssh-key": { "*": "account-settings" },
  "gpg-key": { "*": "account-settings" },
  org: { "*": "org-admin" },
  ruleset: { "*": "repo-settings" },
  attestation: { "*": "read" },
  search: { "*": "read" },
  status: { "*": "read" },
  browse: { "*": "read" },
  codespace: { "*": "api-other" },
  extension: { "*": "api-other" },
}
const NO_REPO = new Set(["gist", "ssh-key", "gpg-key", "search", "status", "org", "codespace", "extension", "api"])

export function ghNeed(args: readonly string[], defaultHost?: string): GhNeed {
  const [group, sub] = args
  if (!group || ["auth", "config", "alias", "completion", "help", "version", "--version", "-v"].includes(group)) return { capability: "read", usesRepo: false, skip: true }
  const repoFlag = value(args, "-R", "--repo")
  const hostname = value(args, "--hostname")
  // `-R "$REPO"`: another repo, only known when the command runs (not the current one).
  const target = repoFlag ? parseRepoArg(repoFlag, defaultHost) ?? (unexpanded(repoFlag) ? { owner: repoFlag } as RepoRef : undefined) : undefined
  if (group === "api") return apiNeed(args.slice(1), hostname ?? defaultHost)
  const table = GROUPS[group]
  let capability = table ? (sub && table[sub]) ?? (sub && READ_SUBS.has(sub) && group !== "secret" && group !== "variable" ? "read" : table["*"]) : "api-other"
  if (group === "repo" && sub === "view") capability = "read"
  if (group === "repo" && (sub === "list" || sub === "view")) capability = "read"
  let explicit: GhNeed["target"]
  if (target) explicit = { owner: target.owner, ...(target.repo && { repo: target.repo }), ...(target.host && { host: target.host }) }
  if (group === "repo" && sub && ["clone", "view", "delete", "fork", "edit", "rename", "archive", "unarchive", "sync", "deploy-key", "create", "set-default"].includes(sub)) {
    const [first] = positionals(args.slice(2), ["--source", "-s", "--remote", "-r", "--template", "-p", "--description", "-d", "--homepage", "-h", "--team", "-t", "--gitignore", "-g", "--license", "-l", "--org", "--clone", "--fork-name", "--yes", "-c", "--repo", "-R", "-b", "--branch", "--default-branch"])
    if (first && (first.includes("/") || unexpanded(first))) {
      const ref = parseRepoArg(first, defaultHost) ?? (unexpanded(first) ? { owner: first } as RepoRef : undefined)
      if (ref) explicit = { owner: ref.owner, ...(ref.repo && { repo: ref.repo }), ...(ref.host && { host: ref.host }) }
    }
    const org = value(args, "--org")
    if (org) explicit = { owner: org }
  }
  if (group === "org" && sub === "list") capability = "read"
  if (["secret", "variable"].includes(group)) { const org = value(args, "-o", "--org"); if (org) explicit = { owner: org } }
  return { capability, ...(explicit && { target: explicit }), usesRepo: !explicit && !NO_REPO.has(group) && !(group === "repo" && (sub === "create" || sub === "list")) }
}

function apiNeed(args: readonly string[], host?: string): GhNeed {
  const method = (value(args, "-X", "--method") ?? (args.some(arg => /^(-f|-F|--field|--raw-field|--input)$/.test(arg) || /^--(raw-)?field=/.test(arg)) ? "POST" : "GET")).toUpperCase()
  const [endpoint = ""] = positionals(args, ["-X", "--method", "-f", "-F", "--field", "--raw-field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"])
  const path = endpoint.replace(/^\/+/, "").replace(/^https?:\/\/[^/]+\/(api\/v3\/)?/, "")
  const parts = path.split(/[/?]/)
  let target: GhNeed["target"]
  // gh fills `{owner}` and `{repo}` from the current repo.
  if (/^\{(owner|repo)\}$/.test(parts[1] ?? "")) target = undefined
  else if (parts[0] === "repos" && parts[1] && parts[2]) target = { owner: parts[1], repo: parts[2] }
  else if ((parts[0] === "orgs" || parts[0] === "users") && parts[1]) target = { owner: parts[1] }
  if (target && host) target = { ...target, host }
  if (path === "graphql") {
    const query = args.join(" ")
    return { capability: /\bmutation\b/.test(query) ? "api-other" : "read", usesRepo: false }
  }
  if (method === "GET" || method === "HEAD") return { capability: /\/(secrets|variables)\b/.test(path) ? "secrets" : "read", ...(target && { target }), usesRepo: /\{owner\}|\{repo\}/.test(path) }
  let capability = "api-other"
  if (/\/(secrets|variables)\b/.test(path)) capability = "secrets"
  else if (method === "DELETE" && parts[0] === "repos" && parts.length === 3) capability = "repo-delete"
  else if (/\/pulls\/\d+\/merge$/.test(path)) capability = "pr-merge"
  else if (/\/pulls\/\d+\/reviews/.test(path)) capability = "review"
  else if (/\/pulls(\/|$)/.test(path)) capability = "pr"
  else if (/\/(issues|labels|milestones)(\/|$)/.test(path)) capability = "issues"
  else if (/\/releases(\/|$)/.test(path)) capability = "releases"
  else if (/\/actions\//.test(path)) capability = "actions"
  else if (/^orgs\/[^/]+\/(members|teams|invitations|memberships|outside_collaborators|settings)/.test(path) || (parts[0] === "orgs" && parts.length === 2)) capability = "org-admin"
  else if (/^(user\/repos|orgs\/[^/]+\/repos)$/.test(path) && method === "POST") capability = "repo-create"
  else if (parts[0] === "repos" && (parts.length === 3 || /\/(collaborators|branches\/[^/]+\/protection|rulesets|hooks|keys|topics|pages)/.test(path))) capability = "repo-settings"
  else if (/^gists/.test(path)) capability = "gists"
  else if (/^user\/(keys|gpg_keys|emails)/.test(path)) capability = "account-settings"
  return { capability, ...(target && { target }), usesRepo: /\{owner\}|\{repo\}/.test(path) }
}
