import crypto from 'node:crypto'

/**
 * Serializes a value cleanly matching Python's:
 *   json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False); f.write('\n')
 * So SHA-256 hashes of normalized offers.json & existing_products.json match prepare_batch.py byte-for-byte.
 */
export function serializePythonCompatibleJson(value: unknown): Buffer {
  const text = stringifyValue(value, 0) + '\n'
  return Buffer.from(text, 'utf8')
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function stringifyValue(val: unknown, depth: number): string {
  if (val === null || val === undefined) return 'null'
  if (typeof val === 'boolean') return val ? 'true' : 'false'
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error(`NON_FINITE_JSON_NUMBER: Out of range float values are not JSON compliant (${val})`)
    }
    return Object.is(val, -0) ? '-0.0' : String(val)
  }
  if (typeof val === 'string') {
    return escapePythonJsonString(val)
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]'
    const childIndent = ' '.repeat((depth + 1) * 2)
    const closingIndent = ' '.repeat(depth * 2)
    const items = val.map((item) => childIndent + stringifyValue(item === undefined ? null : item, depth + 1))
    return `[\n${items.join(',\n')}\n${closingIndent}]`
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return '{}'
    const childIndent = ' '.repeat((depth + 1) * 2)
    const closingIndent = ' '.repeat(depth * 2)
    const lines = entries.map(([k, v]) => `${childIndent}${escapePythonJsonString(k)}: ${stringifyValue(v, depth + 1)}`)
    return `{\n${lines.join(',\n')}\n${closingIndent}}`
  }
  throw new Error(`UNSUPPORTED_JSON_TYPE: ${typeof val}`)
}

function escapePythonJsonString(s: string): string {
  // Match Python json.dumps(..., ensure_ascii=False): escape control chars < 0x20, '"' and '\\', preserve Unicode literally.
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const code = s.charCodeAt(i)
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\b') out += '\\b'
    else if (ch === '\f') out += '\\f'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (code < 0x20) {
      out += '\\u' + code.toString(16).padStart(4, '0')
    } else {
      out += ch
    }
  }
  out += '"'
  return out
}

/**
 * Strict JSON parser matching Python common.py `unique_pairs` + `parse_constant`:
 * - Rejects BOM cleanly (strips UTF-8 BOM if present)
 * - Rejects duplicate keys in any JSON object
 * - Rejects NaN, Infinity, -Infinity and trailing garbage
 */
export function parseStrictJsonNoDuplicateKeys<T = any>(rawText: string): T {
  const clean = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  let pos = 0
  const len = clean.length

  function skipWs(): void {
    while (pos < len) {
      const c = clean.charCodeAt(pos)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++
      else break
    }
  }

  function parseValue(): any {
    skipWs()
    if (pos >= len) throw new Error('JSON_SYNTAX_ERROR: Unexpected end of JSON input')
    const ch = clean[pos]
    if (ch === '{') return parseObject()
    if (ch === '[') return parseArray()
    if (ch === '"') return parseString()
    if (ch === 't') {
      if (clean.startsWith('true', pos)) {
        pos += 4
        return true
      }
      throw new Error(`JSON_SYNTAX_ERROR: Unexpected token at position ${pos}`)
    }
    if (ch === 'f') {
      if (clean.startsWith('false', pos)) {
        pos += 5
        return false
      }
      throw new Error(`JSON_SYNTAX_ERROR: Unexpected token at position ${pos}`)
    }
    if (ch === 'n') {
      if (clean.startsWith('null', pos)) {
        pos += 4
        return null
      }
      throw new Error(`JSON_SYNTAX_ERROR: Unexpected token at position ${pos}`)
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber()
    throw new Error(`JSON_SYNTAX_ERROR: Unexpected character '${ch}' at position ${pos}`)
  }

  function parseString(): string {
    const start = pos
    pos++ // skip opening "
    while (pos < len) {
      const c = clean.charCodeAt(pos)
      if (c === 0x22) {
        pos++
        return JSON.parse(clean.slice(start, pos))
      }
      if (c === 0x5c) {
        pos += 2
        continue
      }
      if (c < 0x20) {
        throw new Error(`JSON_SYNTAX_ERROR: Unescaped control char in string at position ${pos}`)
      }
      pos++
    }
    throw new Error('JSON_SYNTAX_ERROR: Unterminated string')
  }

  function parseNumber(): number {
    const start = pos
    if (clean[pos] === '-') pos++
    if (pos >= len || clean[pos] < '0' || clean[pos] > '9') {
      throw new Error(`JSON_SYNTAX_ERROR: Invalid number at position ${start}`)
    }
    if (clean[pos] === '0') {
      pos++
    } else {
      while (pos < len && clean[pos] >= '0' && clean[pos] <= '9') pos++
    }
    if (pos < len && clean[pos] === '.') {
      pos++
      if (pos >= len || clean[pos] < '0' || clean[pos] > '9') {
        throw new Error(`JSON_SYNTAX_ERROR: Invalid decimal fraction at position ${start}`)
      }
      while (pos < len && clean[pos] >= '0' && clean[pos] <= '9') pos++
    }
    if (pos < len && (clean[pos] === 'e' || clean[pos] === 'E')) {
      pos++
      if (pos < len && (clean[pos] === '+' || clean[pos] === '-')) pos++
      if (pos >= len || clean[pos] < '0' || clean[pos] > '9') {
        throw new Error(`JSON_SYNTAX_ERROR: Invalid exponent at position ${start}`)
      }
      while (pos < len && clean[pos] >= '0' && clean[pos] <= '9') pos++
    }
    const num = Number(clean.slice(start, pos))
    if (!Number.isFinite(num)) {
      throw new Error(`NON_FINITE_JSON_NUMBER: Number at position ${start} is non-finite`)
    }
    return num
  }

  function parseArray(): any[] {
    pos++ // [
    skipWs()
    const arr: any[] = []
    if (pos < len && clean[pos] === ']') {
      pos++
      return arr
    }
    while (true) {
      arr.push(parseValue())
      skipWs()
      if (pos >= len) throw new Error('JSON_SYNTAX_ERROR: Unterminated array')
      if (clean[pos] === ']') {
        pos++
        return arr
      }
      if (clean[pos] !== ',') {
        throw new Error(`JSON_SYNTAX_ERROR: Expected ',' or ']' at position ${pos}`)
      }
      pos++
    }
  }

  function parseObject(): Record<string, any> {
    pos++ // {
    skipWs()
    const obj: Record<string, any> = {}
    const seenKeys = new Set<string>()
    if (pos < len && clean[pos] === '}') {
      pos++
      return obj
    }
    while (true) {
      skipWs()
      if (pos >= len || clean[pos] !== '"') {
        throw new Error(`JSON_SYNTAX_ERROR: Expected string key at position ${pos}`)
      }
      const key = parseString()
      if (seenKeys.has(key)) {
        throw new Error(`DUPLICATE_JSON_KEY: Duplicate JSON key "${key}"`)
      }
      seenKeys.add(key)
      skipWs()
      if (pos >= len || clean[pos] !== ':') {
        throw new Error(`JSON_SYNTAX_ERROR: Expected ':' after key "${key}" at position ${pos}`)
      }
      pos++
      const val = parseValue()
      Object.defineProperty(obj, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true
      })
      skipWs()
      if (pos >= len) throw new Error('JSON_SYNTAX_ERROR: Unterminated object')
      if (clean[pos] === '}') {
        pos++
        return obj
      }
      if (clean[pos] !== ',') {
        throw new Error(`JSON_SYNTAX_ERROR: Expected ',' or '}' at position ${pos}`)
      }
      pos++
    }
  }

  const parsed = parseValue()
  skipWs()
  if (pos !== len) {
    throw new Error(`JSON_SYNTAX_ERROR: Unexpected trailing data at position ${pos}`)
  }
  return parsed as T
}
