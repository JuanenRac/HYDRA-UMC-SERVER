// =============================================================================
// HYDRA-UMC-SERVER - src/redaction.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// Secret redaction for text and JSON-like values, a port of the shared module
// of the SDK (tools/canonical/redaction.py). The cases every implementation
// has to pass are kept in contracts/redaction/vectors.json of the SDK; a copy
// lives in tests/fixtures/redaction_vectors.json and tests/redaction.test.ts
// runs it. A fixed list of well-known secret shapes, never a "looks random"
// heuristic.

export const REDACTED = "[REDACTED]";

const SECRET_KEY_NAMES = [
  "password", "passwd", "pwd",
  "secret", "token", "api_key", "apikey", "api-key",
  "private_key", "privatekey", "private-key",
  "credential", "credentials",
  "ssh_key", "sshkey",
  "auth_key", "auth-key", "authkey", "access_key", "access-key", "accesskey",
  // the same words in the languages of the ecosystem
  "contraseña", "contrasena", "passwort", "kennwort", "senha", "palavra-passe", "palavra_passe",
  "mot de passe", "mot_de_passe", "motdepasse", "パスワード", "密码", "密碼",
];
const KEYS = SECRET_KEY_NAMES.join("|");
// A secret-named key: one of the words anywhere in the name, or a short word that only counts as a whole part of
// the name ("clave", "psk", and "pass" after a prefix: "wifi_pass", never "PASS: test" or "enclave").
const KEY =
  "(?:[A-Za-z0-9_-]*(?:" + KEYS + ")[A-Za-z0-9_-]*" +
  "|(?:[A-Za-z0-9_-]*[_-])?(?:clave|psk)(?:[_-][A-Za-z0-9_-]*)?" +
  "|[A-Za-z0-9_-]*[_-]pass(?:[_-][A-Za-z0-9_-]*)?)";

const KEY_VALUE_RE = new RegExp(
  "(?<![A-Za-z0-9_-])(?<key>(?<name>" + KEY + ")(?<sep>\\s*(?::=|[:=])\\s*))" +
  "(?:(?<quote>[\"'])[^\\r\\n]*?\\k<quote>|(?<value>\\S+))",
  "gi",
);
const JSON_KEY_VALUE_RE = new RegExp(
  "(?<key>\"" + KEY + "\"\\s*:\\s*)" +
  "(?:\"(?:[^\"\\\\]|\\\\.)*\"|-?\\d+(?:\\.\\d+)?|true|false|null)",
  "gi",
);
// Not the closing quote of `"Bearer " + token`, nor a `{token}`, `$TOKEN`, `%s` or `<token>` placeholder.
const BEARER_RE = /\bBearer\s+(?!["'](?:\s|[+,)\]};.%]|$))(?![{$<+%])\S+/gim;
const URL_CREDENTIALS_RE =
  /(?<![A-Za-z0-9+.-])(?<scheme>[A-Za-z][A-Za-z0-9+.-]{0,39}:\/\/)(?<user>[^\s:/@]{1,256}):(?<password>[^\s@]{1,1024})@/g;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_TRUNCATED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?![\s\S]*-----END)[\s\S]*/g;
const TOKEN_SHAPES: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g, // Google API key
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bhf_[A-Za-z0-9]{30,}/g, // HuggingFace
  /[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}/g, // Telegram bot token
];
// Commands whose secret is the argument of a short flag, only next to the name of the command; a $VARIABLE or a
// placeholder is not a secret.
const ARGUMENT = "(?:\"(?![$<{])[^\"\\r\\n]*\"|'(?![$<{])[^'\\r\\n]*'|(?![$<{])[^\\s\"']+)";
const COMMAND_SECRET_RES: RegExp[] = [
  new RegExp("(?<head>\\bsshpass[ \\t]+-p[ \\t]*)" + ARGUMENT, "g"),
  new RegExp("(?<head>\\bmosquitto_(?:pub|sub|rr)\\b[^\\r\\n]{0,512}?[ \\t]-P[ \\t]+)" + ARGUMENT, "g"),
  /(?<head>\bcurl\b[^\r\n]{0,512}?[ \t](?:-u|--user)[ \t]+["']?[^\s:"']{1,256}:)(?![$<{])[^\s"']+/g,
];
// `?key=VALUE` in an address.
const QUERY_SECRET_RE = /(?<head>[?&](?:key|apikey|api_key|sig|auth|pass|pwd)=)[^&\s"'#{}$<>[]{6,}/gi;
// "the password is Xy12345": the value needs a digit, so "the password is wrong" stays readable.
const PROSE_SECRET_RE =
  /(?<head>\b(?:password|passphrase|token|secret|api key|contraseña|clave|passwort|senha|mot de passe)[ \t]+(?:is|es|ist|est|é|è)[ \t]+)(?=[^\s,;]{0,64}[0-9])[^\s,;]{6,}/gi;

// Source code is not a secret: what an unquoted value after a secret-named key has to look like to be left alone.
const CALL_RE = /^(?<callee>[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?<open>\((?:\)|["'A-Za-z_]|$)|\[["'A-Za-z_])/;
const TYPE_NAME_RE = /^(?:str|bytes|int|bool|float|string|String|Optional\[\w+\])[,)\]:]*$/;
const REFERENCE_RE = /^(?<ref>[A-Za-z_]+(?:\.[A-Za-z_]+)*)[,);:]*$/;
const NAME_LITERAL_RE = /^(?:[A-Z][A-Z0-9_]*|[a-z_-]+|[\w./~-]*\.[a-z]{1,5}|[rwab+]{0,3}|utf-?8|)$/;
const LITERAL_RE = /"([^"\r\n]*)"|'([^'\r\n]*)'/g;
const MAX_EXPRESSION = 200;

/** True when the unquoted `value` of `name<sep>value` is an expression of a program and not the secret. */
function isSourceCode(name: string, sep: string, value: string, rest: string): boolean {
  if (value.startsWith("=") || ["None", "True", "False", "null", "nil", "undefined"].includes(value.replace(/[,);:]+$/, ""))) return true;
  if (sep.trim() === ":" && TYPE_NAME_RE.test(value)) return true;
  const spaced = /^\s/.test(sep);
  const ref = REFERENCE_RE.exec(value)?.groups?.ref;
  if (ref !== undefined) {
    if (ref === name.slice(name.lastIndexOf(".") + 1)) return true;
    if (spaced && /[_.]/.test(ref) && SECRET_KEY_NAMES.some((word) => ref.toLowerCase().includes(word))) return true;
  }
  const call = CALL_RE.exec(value)?.groups;
  if (!call || !(spaced || call.callee.includes(".") || call.open === "()")) return false;
  // an unclosed bracket on the line is a password with a bracket, not a call
  if (!(value.endsWith("(") && rest === value) && !rest.includes(call.open.startsWith("(") ? ")" : "]")) return false;
  return Array.from(rest.matchAll(LITERAL_RE)).every((m) => NAME_LITERAL_RE.test((m[1] ?? "") + (m[2] ?? "")));
}
const BASIC_AUTH_RE = /\b((?:proxy-)?authorization\s*[:=]\s*)basic\s+[A-Za-z0-9+/=]{6,}/gi;
const FLAG_VALUE_RE = new RegExp(
  "(?<flag>(?<![A-Za-z0-9_-])--?" + KEY + ")" +
  "(?<sep>[ \\t]+)(?!-)(?<value>\\S+)",
  "gi",
);
const BASIC_BARE_RE = /\bBasic\s+(?=[A-Za-z0-9+/=_-]*[0-9+/=])[A-Za-z0-9+/=_-]{8,}/g;
const COOKIE_RE = /(?<header>\b(?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi;
const URL_TOKEN_USERINFO_RE =
  /(?<![A-Za-z0-9+.-])(?<scheme>[A-Za-z][A-Za-z0-9+.-]{0,39}:\/\/)(?<token>[^\s:/@]{16,1024})@/g;
const SECRET_KEY_PATTERN_SRC =
  "(?<![A-Za-z0-9_-])\"?" + KEY + "\"?\\s*[:=]\\s*";

function redactNestedStructuredValues(text: string): string {
  const pattern = new RegExp(SECRET_KEY_PATTERN_SRC, "gi");
  const pieces: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[0].length === 0) { pattern.lastIndex++; continue; }
    if (match.index < cursor) continue;
    const valueStart = match.index + match[0].length;
    if (valueStart >= text.length || (text[valueStart] !== "{" && text[valueStart] !== "[")) continue;
    const opening = text[valueStart];
    const closing = opening === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let i = valueStart; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") inString = true;
      else if (ch === opening) depth++;
      else if (ch === closing) {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end < 0) continue;
    pieces.push(text.slice(cursor, match.index));
    pieces.push(match[0] + REDACTED);
    cursor = end;
    pattern.lastIndex = Math.max(pattern.lastIndex, end);
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text.replace(PEM_TRUNCATED_RE, REDACTED);
  result = result.replace(PEM_BLOCK_RE, REDACTED);
  result = result.replace(BEARER_RE, `Bearer ${REDACTED}`);
  result = result.replace(BASIC_AUTH_RE, (_m, head: string) => `${head}Basic ${REDACTED}`);
  result = result.replace(BASIC_BARE_RE, `Basic ${REDACTED}`);
  result = result.replace(COOKIE_RE, (...a) => `${(a[a.length - 1] as Record<string, string>).header}${REDACTED}`);
  for (const shape of TOKEN_SHAPES) result = result.replace(shape, REDACTED);
  for (const pattern of [...COMMAND_SECRET_RES, QUERY_SECRET_RE, PROSE_SECRET_RE]) {
    result = result.replace(pattern, (...a) => `${(a[a.length - 1] as Record<string, string>).head}${REDACTED}`);
  }
  result = result.replace(URL_TOKEN_USERINFO_RE, (...a) => `${(a[a.length - 1] as Record<string, string>).scheme}${REDACTED}@`);
  result = result.replace(URL_CREDENTIALS_RE, (...a) => {
    const g = a[a.length - 1] as Record<string, string>;
    return `${g.scheme}${g.user}:${REDACTED}@`;
  });
  result = redactNestedStructuredValues(result);
  result = result.replace(JSON_KEY_VALUE_RE, (...a) => `${(a[a.length - 1] as Record<string, string>).key}${REDACTED}`);
  result = result.replace(KEY_VALUE_RE, (...a) => {
    const g = a[a.length - 1] as Record<string, string | undefined>;
    const [match, offset, whole] = [a[0] as string, a[a.length - 3] as number, a[a.length - 2] as string];
    if (g.value !== undefined) {
      const start = offset + match.length - g.value.length;
      const rest = whole.slice(start, start + MAX_EXPRESSION).split("\n", 1)[0];
      if (isSourceCode(g.name as string, g.sep as string, g.value, rest)) return match;
    }
    return `${g.key}${REDACTED}`;
  });
  result = result.replace(FLAG_VALUE_RE, (...a) => {
    const g = a[a.length - 1] as Record<string, string>;
    return `${g.flag}${g.sep}${REDACTED}`;
  });
  return result;
}

export function redactJson(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === "object") {
    const keyOnly = new RegExp("^" + SECRET_KEY_PATTERN_SRC + "$", "i");
    const cleaned: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (keyOnly.test(key + ":") && (typeof item === "string" || typeof item === "number")) cleaned[key] = REDACTED;
      else cleaned[key] = redactJson(item);
    }
    return cleaned;
  }
  return value;
}

export function redactLines(lines: string[]): string[] {
  if (lines.length === 0) return [];
  return redactSecrets(lines.join("\n")).split("\n");
}
