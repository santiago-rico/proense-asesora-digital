import { describe, it, expect } from 'vitest';
import { escapeHtml, escapeHtmlFields, toPlainText, mailtoHref, safeHref } from './html-escape';

const PAYLOAD = `<b>x</b>" & '`;
const ESCAPED_PAYLOAD = '&lt;b&gt;x&lt;/b&gt;&quot; &amp; &#39;';

describe('escapeHtml', () => {
  it('escapes & < > " and \'', () => {
    expect(escapeHtml(PAYLOAD)).toBe(ESCAPED_PAYLOAD);
  });

  it.each([null, undefined])('returns an empty string for %s', value => {
    expect(escapeHtml(value)).toBe('');
  });

  it.each([0, 42, -1.5, true, false])('returns the string form of %s, as DOMPurify.sanitize did', value => {
    expect(escapeHtml(value)).toBe(String(value));
  });

  it('leaves plain text, accents and emoji as they are', () => {
    expect(escapeHtml('María Gómez')).toBe('María Gómez');
    expect(escapeHtml('Seguro de vida 🚗 ñandú')).toBe('Seguro de vida 🚗 ñandú');
    expect(escapeHtml('')).toBe('');
  });

  it('escapes an ampersand in otherwise plain text', () => {
    expect(escapeHtml('Pérez & Hijos')).toBe('Pérez &amp; Hijos');
  });

  it('escapes an already-escaped string again, so callers must escape exactly once', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
    expect(escapeHtml(escapeHtml('<b>'))).toBe('&amp;lt;b&amp;gt;');
  });
});

describe('escapeHtmlFields', () => {
  it('escapes strings at the top level, in nested plain objects and in arrays', () => {
    const input = {
      nombre: PAYLOAD,
      birthDate: { day: '<1>', month: '"2"', year: "'3'" },
      files: { cedula: ['a&b.pdf', '<script>.png'] } as Record<string, string[]>,
    };

    expect(escapeHtmlFields(input)).toEqual({
      nombre: ESCAPED_PAYLOAD,
      birthDate: { day: '&lt;1&gt;', month: '&quot;2&quot;', year: '&#39;3&#39;' },
      files: { cedula: ['a&amp;b.pdf', '&lt;script&gt;.png'] },
    });
  });

  it('leaves booleans, numbers, undefined, null and Dates untouched', () => {
    const date = new Date('2024-01-02T00:00:00Z');
    const input = { acepta: true, rechaza: false, monto: 42, cero: 0, opcional: undefined, vacio: null, fecha: date };

    const result = escapeHtmlFields(input);

    expect(result).toEqual(input);
    expect(result.fecha).toBe(date);
    expect(result.acepta).toBe(true);
    expect(result.rechaza).toBe(false);
    expect(result.monto).toBe(42);
    expect(result.cero).toBe(0);
    expect(result.opcional).toBeUndefined();
    expect(result.vacio).toBeNull();
  });

  it('keeps keys, including those with undefined values', () => {
    const input = { a: 'x', b: undefined, c: { d: undefined } };
    const result = escapeHtmlFields(input);
    expect(Object.keys(result)).toEqual(['a', 'b', 'c']);
    expect(Object.keys(result.c)).toEqual(['d']);
  });

  it('does not mutate the input', () => {
    const input = { nombre: '<b>', nested: { v: '&' }, list: ['<i>'] };
    const snapshot = structuredClone(input);

    const result = escapeHtmlFields(input);

    expect(input).toEqual(snapshot);
    expect(result).not.toBe(input);
    expect(result.nested).not.toBe(input.nested);
    expect(result.list).not.toBe(input.list);
  });

  it('escapes a bare string and arrays of strings', () => {
    expect(escapeHtmlFields(PAYLOAD)).toBe(ESCAPED_PAYLOAD);
    expect(escapeHtmlFields(['<', '>'])).toEqual(['&lt;', '&gt;']);
  });
});

describe('toPlainText', () => {
  it.each([
    ['\\r\\n', 'a\r\nb'],
    ['\\n', 'a\nb'],
    ['\\r', 'a\rb'],
    ['\\t', 'a\tb'],
    ['\\u0000', 'a\u0000b'],
    ['\\u007F', 'a\u007Fb'],
    ['\\u0085', 'a\u0085b'],
    ['\\u2028', 'a\u2028b'],
    ['\\u2029', 'a\u2029b'],
  ])('replaces %s with a single space', (_label, input) => {
    expect(toPlainText(input)).toBe('a b');
  });

  it('collapses repeated spaces and trims', () => {
    expect(toPlainText('  a  \r\n\r\n  b   ')).toBe('a b');
    expect(toPlainText('Asunto:\nBcc: x@evil.com')).toBe('Asunto: Bcc: x@evil.com');
  });

  it.each([null, undefined, '', '   ', '\r\n\t', '\u0000\u2028'])('returns the fallback for %j', value => {
    expect(toPlainText(value, 'Cliente')).toBe('Cliente');
    expect(toPlainText(value)).toBe('');
  });

  it('does not HTML-escape', () => {
    expect(toPlainText(PAYLOAD)).toBe(PAYLOAD);
    expect(toPlainText('Pérez & Hijos')).toBe('Pérez & Hijos');
  });

  it('turns numbers into strings', () => {
    expect(toPlainText(42)).toBe('42');
    expect(toPlainText(0)).toBe('0');
  });
});

describe('mailtoHref', () => {
  it('builds a mailto: link for a valid address', () => {
    expect(mailtoHref('ana@example.com')).toBe('mailto:ana@example.com');
  });

  it('trims surrounding whitespace from the address', () => {
    expect(mailtoHref('  ana@example.com  ')).toBe('mailto:ana@example.com');
  });

  it('accepts apostrophes and plus signs in the local part', () => {
    expect(mailtoHref("o'brien+test@example.co")).toBe("mailto:o'brien+test@example.co");
  });

  it('omits the query when the subject is empty after cleaning', () => {
    expect(mailtoHref('ana@example.com', '')).toBe('mailto:ana@example.com');
    expect(mailtoHref('ana@example.com', ' \n ')).toBe('mailto:ana@example.com');
  });

  it('URL-encodes the subject so &, ?, # and = stay part of it', () => {
    const subject = 'Re: Pérez & Hijos? #1 = cotización\ncc=evil@example.com';
    const href = mailtoHref('ana@example.com', subject);

    expect(href).not.toBeNull();
    const [base, query, ...rest] = href!.split('?');
    expect(base).toBe('mailto:ana@example.com');
    expect(rest).toEqual([]);
    expect(query).not.toMatch(/[&#\s\n]/);
    expect(query.match(/subject=/g)).toHaveLength(1);

    const params = new URLSearchParams(query);
    expect([...params.keys()]).toEqual(['subject']);
    expect(decodeURIComponent(query.slice('subject='.length))).toBe(toPlainText(subject));
  });

  it.each([
    ['a space', 'ana gomez@example.com'],
    ['a double quote', '"ana"@example.com'],
    ['<', '<ana@example.com'],
    ['>', 'ana@example.com>'],
    ['?', 'ana@example.com?subject=x'],
    ['&', 'ana&x@example.com'],
    ['#', 'ana#x@example.com'],
    ['a newline', 'ana@example.com\nbcc@example.com'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['no @', 'ana.example.com'],
    ['an empty string', ''],
  ])('returns null for an address with %s', (_label, address) => {
    expect(mailtoHref(address)).toBeNull();
  });
});

describe('safeHref', () => {
  it.each([
    'http://example.com',
    'https://proense.co/seguros?x=1#y',
    'HTTPS://EXAMPLE.COM',
    'mailto:ana@example.com',
    'tel:+573001234567',
    '#',
    '#anchor',
  ])('keeps %s', href => {
    expect(safeHref(href)).toBe(href);
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '/foo',
    '',
  ])('returns # for %j', href => {
    expect(safeHref(href)).toBe('#');
  });
});
