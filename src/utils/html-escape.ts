/**
 * Output encoding for the transactional emails.
 *
 * Every form value is plain text: names, ID numbers, amounts, comments. The
 * email templates build HTML by joining strings, so each submitted value is
 * escaped where it enters that HTML (escapeHtml / escapeHtmlFields), and is
 * shown exactly as typed instead of being interpreted as markup. Values that
 * end up outside the HTML, in an email subject, a recipient name or an
 * attachment name, stay unescaped but lose line breaks and control characters
 * (toPlainText). Links built from submitted values go through mailtoHref and
 * safeHref.
 *
 * This replaces DOMPurify + jsdom on the server: jsdom's HTML parser was the
 * only reason the api/ functions loaded jsdom, and its patched releases cannot
 * be loaded by Vercel's function launcher.
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes a value for use as HTML text or inside a quoted attribute.
 * null and undefined become '', numbers and booleans their string form, as
 * DOMPurify.sanitize returned them.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, char => HTML_ESCAPES[char]);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Escapes every string in a template's data, including inside nested plain
 * objects and arrays. Other values (booleans, numbers, undefined, Dates, Files)
 * are kept as they are, so the template's own logic (`=== 'si'`, `=== true`,
 * optional checks) still sees the same values.
 */
export function escapeHtmlFields<T>(value: T): T {
  if (typeof value === 'string') return escapeHtml(value) as T;
  if (Array.isArray(value)) return value.map(item => escapeHtmlFields(item)) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, escapeHtmlFields(item)]),
    ) as T;
  }
  return value;
}

/** C0 and C1 control characters (line breaks and tabs among them) and the Unicode line/paragraph separators. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;

/**
 * A submitted value for a plain-text slot outside the HTML: an email subject,
 * a recipient name, an attachment name. Line breaks and other control
 * characters become a single space, so a value can't add a line to the
 * message or break the attachment's name. Not HTML-escaped: these slots show
 * text as is. Empty results fall back to `fallback`.
 */
export function toPlainText(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback;
  const text = String(value).replace(CONTROL_CHARACTERS, ' ').replace(/ {2,}/g, ' ').trim();
  return text || fallback;
}

/** Addresses the agent can reply to: no spaces, quotes, angle brackets or URL syntax. */
const MAILTO_ADDRESS = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * A mailto: link to a submitted address, or null when the address could carry
 * anything but an address (the endpoints already validate it, so null should
 * not happen). The subject is URL-encoded, so a value with "&", "?" or "#" in
 * it stays part of the subject. Not HTML-escaped: Button does that.
 */
export function mailtoHref(email: string, subject?: string): string | null {
  const address = email.trim();
  if (!MAILTO_ADDRESS.test(address)) return null;
  const plainSubject = toPlainText(subject);
  return plainSubject ? `mailto:${address}?subject=${encodeURIComponent(plainSubject)}` : `mailto:${address}`;
}

const SAFE_HREF = /^(?:https?:|mailto:|tel:|#)/i;

/**
 * An href that is safe to put in a link: http(s), mailto, tel or a fragment.
 * Anything else, javascript: and data: included, becomes '#'. Escaping alone
 * would not block those, since an escaped javascript: URL still runs.
 * Returns the URL unescaped; escape it for the attribute.
 */
export function safeHref(href: string): string {
  const url = href.trim();
  return SAFE_HREF.test(url) ? url : '#';
}
