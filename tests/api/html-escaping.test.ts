import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { VercelRequest, VercelResponse } from '../../api/_utils/vercel-types';

/**
 * Every form endpoint, end to end: a submission whose text fields and file
 * names carry HTML and quotes produces emails in which none of it is
 * interpreted. Each field gets its own marker, `<b>ID</b>" & '`, so a failure
 * names the field. HTML must hold the escaped marker exactly once escaped;
 * subjects, Brevo recipient names and attachment names hold it as typed,
 * without line breaks.
 *
 * Fields that validation restricts (emails, phone numbers that must be digits,
 * enums, dates) can't carry the marker and get ordinary values.
 */

// The endpoints import the Brevo client at top level; send-email.ts calls
// Brevo with fetch, which is stubbed per test.
vi.mock('../../src/utils/brevo.js', () => ({
  sendTransactionalEmail: vi.fn(),
}));

interface UploadedFile {
  filepath: string;
  originalFilename: string;
  mimetype: string;
  size: number;
}

// Multipart endpoints: formidable hands over `parsed`, and every CSRF token verifies.
const parsed = vi.hoisted(() => ({
  fields: {} as Record<string, string[]>,
  files: {} as Record<string, UploadedFile[]>,
}));
vi.mock('formidable', () => ({
  default: () => ({
    parse: (
      _req: unknown,
      cb: (err: null, fields: Record<string, string[]>, files: Record<string, UploadedFile[]>) => void,
    ) => cb(null, parsed.fields, parsed.files),
  }),
}));
vi.mock('csrf', () => ({
  default: class {
    verify() {
      return true;
    }
  },
}));

import sendEmail from '../../api/send-email';
import sendQuoteRequest from '../../api/send-quote-request';
import sendInsuranceApplication from '../../api/send-insurance-application-email';
import sendCancellationRequest from '../../api/send-cancellation-request';
import sendModificationRequest from '../../api/send-modification-request';
import { _store } from '../../api/_utils/rate-limiter';
import { sendTransactionalEmail } from '../../src/utils/brevo.js';
import { HOGAR_ASEGURABILIDAD_KEYS } from '../../src/data/hogarAsegurabilidad';
import { SALUD_ASEGURABILIDAD_QUESTIONS } from '../../src/data/saludAsegurabilidad';

type Handler = (req: VercelRequest, res: VercelResponse) => Promise<unknown>;

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

/** What the attacker types into a field. */
const marker = (id: string) => `<b>${id}</b>" & '`;
/** The same text, escaped once for HTML. */
const escapedMarker = (id: string) => `&lt;b&gt;${id}&lt;/b&gt;&quot; &amp; &#39;`;
/** Each field carries its own marker, named after the field. */
const markers = (fields: string[]) => Object.fromEntries(fields.map(field => [field, marker(field)]));

const CLIENT_EMAIL = 'maria.gomez@example.com';
/** A file name that carries the marker; the upload checks accept it as a PDF. */
const MARKED_FILE_NAME = `${marker('file')}.pdf`;
const LINE_BREAK_NAME = 'Ana\r\nBcc: evil@example.com\u2028X';
const LINE_BREAK_FILE_NAME = 'cedula\r\nContent-Type: text/html\t.pdf';

/** Nothing in the HTML is a tag from the input, and nothing is escaped twice. */
function expectNoMarkup(html: string) {
  expect(html).not.toContain('<b>');
  expect(html).not.toContain('</b>');
  expect(html).not.toMatch(/&amp;(?:amp|lt|gt|quot|#39);/);
}

function expectEscaped(html: string, ids: string[]) {
  expectNoMarkup(html);
  for (const id of ids) expect(html, `field ${id}`).toContain(escapedMarker(id));
}

/** A value from an optional field that wasn't sent must not show up as text. */
function expectNoMissingValueText(html: string) {
  expect(html).not.toMatch(/\bundefined\b/);
  expect(html).not.toMatch(/\bnull\b/);
  expect(html).not.toContain('[object Object]');
}

/** Line breaks, tabs and Unicode line separators. */
const LINE_BREAKS = /[\r\n\t\u2028\u2029]/;

// ---------------------------------------------------------------------------
// Requests and captured emails
// ---------------------------------------------------------------------------

let tempDir: string;
let fileCount = 0;

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');

function upload(originalFilename: string): UploadedFile {
  const filepath = path.join(tempDir, `upload-${++fileCount}`);
  fs.writeFileSync(filepath, PDF);
  return { filepath, originalFilename, mimetype: 'application/pdf', size: PDF.length };
}

const HEADERS = { cookie: '_csrf_secret=secret', 'x-csrf-token': 'token', 'x-forwarded-for': '203.0.113.7', host: 'proense.example' };

function multipartRequest(fields: Record<string, string>, files: Record<string, UploadedFile[]> = {}): VercelRequest {
  parsed.fields = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, [value]]));
  parsed.files = files;
  return { method: 'POST', headers: HEADERS } as unknown as VercelRequest;
}

function jsonRequest(body: Record<string, string>): VercelRequest {
  return { method: 'POST', headers: HEADERS, body } as unknown as VercelRequest;
}

function response() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    setHeader: vi.fn(),
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
    end: vi.fn(),
  };
  return res;
}

interface SentEmail {
  to: { email: string; name?: string }[];
  subject: string;
  htmlContent: string;
  attachment?: { name: string; content: string }[];
}

/** Every email the handler sent, through the Brevo helper or (send-email.ts) through fetch. */
function sentEmails(): SentEmail[] {
  const viaHelper = vi.mocked(sendTransactionalEmail).mock.calls.map(([payload]) => payload as SentEmail);
  const viaFetch = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as SentEmail);
  return [...viaHelper, ...viaFetch];
}

const isClientEmail = (email: SentEmail) => email.to.some(recipient => recipient.email === CLIENT_EMAIL);

function agentEmail(): SentEmail {
  const emails = sentEmails().filter(email => !isClientEmail(email));
  expect(emails).toHaveLength(1);
  return emails[0];
}

function clientEmail(): SentEmail {
  const emails = sentEmails().filter(isClientEmail);
  expect(emails).toHaveLength(1);
  return emails[0];
}

async function submit(handler: Handler, req: VercelRequest) {
  const res = response();
  await handler(req, res as unknown as VercelResponse);
  expect(res.body, JSON.stringify(res.body)).toBeDefined();
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  return res;
}

const ORIGINAL_ENV = { ...process.env };

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'html-escaping-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  _store.clear();
  vi.mocked(sendTransactionalEmail).mockReset();
  vi.mocked(sendTransactionalEmail).mockResolvedValue({ success: true });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ messageId: 'test' }) })));
  process.env.BREVO_API_KEY = 'test-key';
  process.env.BREVO_SENDER_EMAIL = 'no-reply@proense.example';
  process.env.BREVO_SENDER_NAME = 'Proense';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...ORIGINAL_ENV };
});

// ---------------------------------------------------------------------------
// Lead form (send-email.ts): JSON body, one email to the agents, sent with fetch
// ---------------------------------------------------------------------------

describe('send-email (asesoría)', () => {
  const TEXT_FIELDS = ['nombre', 'telefono', 'tipoSeguro', 'mensaje'];

  it('escapes every text field in the HTML and keeps the subject as typed', async () => {
    await submit(sendEmail, jsonRequest({ ...markers(TEXT_FIELDS), email: CLIENT_EMAIL }));

    const email = agentEmail();
    expectEscaped(email.htmlContent, TEXT_FIELDS);
    expect(email.subject).toBe(`Nuevo Lead de Asesoría: ${marker('nombre')}`);
  });

  it('keeps line breaks out of the subject', async () => {
    await submit(sendEmail, jsonRequest({ nombre: LINE_BREAK_NAME, email: CLIENT_EMAIL, tipoSeguro: 'vida' }));

    expect(agentEmail().subject).toBe('Nuevo Lead de Asesoría: Ana Bcc: evil@example.com X');
  });

  it('renders when the optional fields are missing', async () => {
    await submit(sendEmail, jsonRequest({ nombre: 'María Gómez', email: CLIENT_EMAIL, tipoSeguro: 'vida' }));

    const { htmlContent } = agentEmail();
    expectNoMissingValueText(htmlContent);
    expect(htmlContent).toContain('No proporcionado');
  });
});

// ---------------------------------------------------------------------------
// Quote request (send-quote-request.ts): JSON body, client and agent emails
// ---------------------------------------------------------------------------

describe('send-quote-request (cotización)', () => {
  /** Every type shows these in the agent email. */
  const COMMON_TEXT_FIELDS = ['firstName', 'lastName', 'birthDate_month', 'phoneNumber', 'city', 'address', 'occupationSector', 'additionalComments'];

  const base = (insuranceType: string) => ({
    birthDate_day: '05',
    birthDate_year: '1990',
    email: CLIENT_EMAIL,
    cedula: '1234567890',
    employmentStatus: 'empleado_completo',
    insuranceType,
    acceptTerms: 'true',
    website: '',
  });

  /**
   * Per insurance type: the free-text fields it shows, and the Sí/No and
   * choice answers that make all of them show. petType is not shown as typed
   * (the email says Perro or Gato), but it still must not reach the HTML raw.
   */
  const CASES: { name: string; insuranceType: string; shown: string[]; notShown?: string[]; answers?: Record<string, string> }[] = [
    {
      name: 'vida',
      insuranceType: 'vida',
      shown: ['monthlyIncome', 'maritalStatus', 'height', 'weight', 'epsName', 'sportsDetails', 'healthConditionsDetails'],
      answers: { hasChildren: 'si', practicesSports: 'si', hasHealthConditions: 'si' },
    },
    {
      name: 'auto',
      insuranceType: 'auto',
      shown: ['vehiclePlate', 'vehicleCity', 'vehicleType', 'vehicleUse', 'accessoriesValue', 'accessoriesType'],
      answers: { hasAccessories: 'si' },
    },
    {
      name: 'hogar, an apartment (shows the floor)',
      insuranceType: 'hogar',
      shown: [
        'propertyRelationship', 'propertyUse', 'ownerName', 'ownerCedula', 'ownerBirthDate', 'insuredPropertyAddress',
        'insuredPropertyCity', 'constructionType', 'constructionYear', 'unitFloor', 'buildingFloors', 'basementCount',
        'estrato', 'propertyArea', 'propertyValue', 'insuranceMethod', 'contentsValue', 'electricContentsValue',
        'theftValue', 'portableContentsValue',
      ],
      answers: { propertyType: 'apartamento', residesInProperty: 'si', hasEconomicActivity: 'no', wantsContentsCoverage: 'si' },
    },
    {
      name: 'hogar, the property type as typed',
      insuranceType: 'hogar',
      shown: ['propertyType'],
    },
    {
      name: 'salud',
      insuranceType: 'salud',
      shown: ['height', 'weight', 'epsName', 'sportsDetails', 'healthConditionsDetails', 'preExistingConditions'],
      answers: { practicesSports: 'si', hasHealthConditions: 'si' },
    },
    {
      name: 'mascotas',
      insuranceType: 'mascotas',
      shown: ['petName', 'petGender', 'petAge', 'petBreed', 'petSeriousIllnessDetails'],
      notShown: ['petType'],
      answers: { petVaccinated: 'si', petHasSeriousIllness: 'si' },
    },
  ];

  it.each(CASES)('$name: escapes every text field in both emails', async ({ insuranceType, shown, notShown = [], answers = {} }) => {
    await submit(sendQuoteRequest, jsonRequest({
      ...base(insuranceType),
      ...markers([...COMMON_TEXT_FIELDS, ...shown, ...notShown]),
      ...answers,
    }));

    expectEscaped(agentEmail().htmlContent, [...COMMON_TEXT_FIELDS, ...shown]);
    const client = clientEmail();
    expectEscaped(client.htmlContent, ['firstName', 'lastName', 'phoneNumber', 'city']);
    expect(client.to[0].name).toBe(`${marker('firstName')} ${marker('lastName')}`);
  });

  it('keeps line breaks out of the recipient name', async () => {
    await submit(sendQuoteRequest, jsonRequest({
      ...base('vida'), firstName: LINE_BREAK_NAME, lastName: 'Gómez', birthDate_month: '11',
      phoneNumber: '3001234567', city: 'Bogotá', address: 'Calle 1',
    }));

    expect(clientEmail().to[0].name).toBe('Ana Bcc: evil@example.com X Gómez');
  });

  it.each(['vida', 'auto', 'hogar', 'salud', 'mascotas'])('%s: renders when the optional fields are missing', async insuranceType => {
    await submit(sendQuoteRequest, jsonRequest({
      ...base(insuranceType), firstName: 'María', lastName: 'Gómez', birthDate_month: '11',
      phoneNumber: '3001234567', city: 'Bogotá', address: 'Calle 1',
    }));

    expectNoMissingValueText(agentEmail().htmlContent);
    expectNoMissingValueText(clientEmail().htmlContent);
  });
});

// ---------------------------------------------------------------------------
// Insurance application (send-insurance-application-email.ts): multipart
// ---------------------------------------------------------------------------

describe('send-insurance-application-email (emisión)', () => {
  const required = {
    telefono: '+573001234567',
    email: CLIENT_EMAIL,
    aceptaTerminosYPolitica: 'true',
    aceptaDeclaracionAsesoria: 'true',
    website: '',
    ...Object.fromEntries(HOGAR_ASEGURABILIDAD_KEYS.map(key => [key, ''])),
  };

  /** Shown in the summary table whatever the insurance type, given these answers. */
  const TEXT_FIELDS = [
    'nombreCompleto', 'tipoSeguro', 'metodoPago', 'periodicidadPago', 'numeroCedula', 'beneficiarios',
    'listaBeneficiarios', 'numeroCedulaRepLegal', 'nit', 'enfermedadesEspecificar', 'valorActualDeuda',
    'ingresosNoDeclarante', 'egresosNoDeclarante', 'activosNoDeclarante', 'pasivosNoDeclarante',
  ];
  const answers = { tieneEnfermedadesDiagnosticadas: 'si', conduceMoto: 'si', declaraRenta: 'no' };

  const SALUD_TEXT_KEYS = SALUD_ASEGURABILIDAD_QUESTIONS.filter(q => q.type === 'text').map(q => q.key);
  /** Every vida/salud question answered "Sí", so every follow-up is shown. */
  const saludAllSi = Object.fromEntries(
    SALUD_ASEGURABILIDAD_QUESTIONS.filter(q => q.type === 'siNo').map(q => [q.key, 'si']),
  );

  it('escapes every text field and file name in both emails and keeps headers as typed', async () => {
    const file = upload(MARKED_FILE_NAME);
    await submit(sendInsuranceApplication, multipartRequest(
      { ...required, ...markers(TEXT_FIELDS), ...answers },
      { fotoCedula: [file] },
    ));

    const agent = agentEmail();
    const client = clientEmail();
    expectEscaped(agent.htmlContent, [...TEXT_FIELDS, 'file']);
    expectEscaped(client.htmlContent, [...TEXT_FIELDS, 'file']);
    expect(agent.htmlContent).toContain(`href="mailto:${CLIENT_EMAIL}"`);

    expect(agent.subject).toBe(`Nueva Solicitud de Póliza: ${marker('nombreCompleto')} - ${marker('tipoSeguro')}`);
    expect(client.subject).toBe(`Confirmación de tu solicitud de seguro: ${marker('tipoSeguro')}`);
    expect(client.to[0].name).toBe(marker('nombreCompleto'));
    expect(agent.attachment?.map(a => a.name)).toEqual([MARKED_FILE_NAME]);
  });

  it('escapes the vida/salud declaration answers', async () => {
    await submit(sendInsuranceApplication, multipartRequest({
      ...required, nombreCompleto: 'María Gómez', tipoSeguro: 'vida', metodoPago: 'tarjeta', periodicidadPago: 'mensual',
      declaraRenta: 'si', ...saludAllSi, ...markers(SALUD_TEXT_KEYS),
    }));

    expectEscaped(agentEmail().htmlContent, SALUD_TEXT_KEYS);
    expectEscaped(clientEmail().htmlContent, SALUD_TEXT_KEYS);
  });

  it('keeps line breaks out of subjects, the recipient name and attachment names', async () => {
    await submit(sendInsuranceApplication, multipartRequest(
      { ...required, nombreCompleto: LINE_BREAK_NAME, tipoSeguro: 'auto\nX', metodoPago: 'tarjeta', periodicidadPago: 'mensual', declaraRenta: 'si' },
      { fotoCedula: [upload(LINE_BREAK_FILE_NAME)] },
    ));

    const agent = agentEmail();
    const client = clientEmail();
    for (const header of [agent.subject, client.subject, client.to[0].name ?? '', ...(agent.attachment ?? []).map(a => a.name)]) {
      expect(header).not.toMatch(LINE_BREAKS);
    }
    expect(agent.subject).toBe('Nueva Solicitud de Póliza: Ana Bcc: evil@example.com X - auto X');
    expect(agent.attachment?.[0].name).toBe('cedula Content-Type: text/html .pdf');
  });

  it('renders when the optional fields are missing', async () => {
    await submit(sendInsuranceApplication, multipartRequest({
      ...required, nombreCompleto: 'María Gómez', tipoSeguro: 'auto', metodoPago: 'tarjeta', periodicidadPago: 'mensual', declaraRenta: 'si',
    }));

    expectNoMissingValueText(agentEmail().htmlContent);
    expectNoMissingValueText(clientEmail().htmlContent);
  });
});

// ---------------------------------------------------------------------------
// Cancellation and modification requests: multipart, same shape
// ---------------------------------------------------------------------------

const SERVICE_ENDPOINTS: {
  name: string;
  handler: Handler;
  /** Free-text fields besides otroSeguro, which only shows when tipoSeguro is 'otro'. */
  textFields: string[];
  /** Fields validation limits below a full marker, sent with a short id. */
  shortIds: Record<string, string>;
  required: Record<string, string>;
  subjectPrefix: string;
  replySubject: (aseguradora: string) => string;
}[] = [
  {
    name: 'send-cancellation-request (cancelación)',
    handler: sendCancellationRequest,
    textFields: ['nombreCompleto', 'numeroCedula', 'nombreAseguradora', 'numeroPoliza', 'tipoSeguro', 'cancellationReason'],
    // numeroCedula allows at most 20 characters.
    shortIds: { numeroCedula: 'ced' },
    required: { numeroCedula: '1234567890', nombreAseguradora: 'Seguros Ejemplo' },
    subjectPrefix: 'Solicitud de Cancelación: ',
    replySubject: aseguradora => `Re: Solicitud de Cancelación - ${aseguradora}`,
  },
  {
    name: 'send-modification-request (modificación)',
    handler: sendModificationRequest,
    textFields: ['nombreCompleto', 'numeroCedula', 'nombreAseguradora', 'numeroPoliza', 'tipoSeguro', 'modificaciones'],
    shortIds: {},
    required: { numeroCedula: '1234567890', nombreAseguradora: 'Seguros Ejemplo', modificaciones: 'Cambiar la placa' },
    subjectPrefix: 'Solicitud de Modificación: ',
    replySubject: aseguradora => `Re: Solicitud de Modificación - ${aseguradora}`,
  },
];

describe.each(SERVICE_ENDPOINTS)('$name', ({ handler, textFields, shortIds, required, subjectPrefix, replySubject }) => {
  const common = { telefono: '+573001234567', email: CLIENT_EMAIL, aceptaTerminosYPolitica: 'true', website: '' };
  const id = (field: string) => shortIds[field] ?? field;
  const markedFields = Object.fromEntries(textFields.map(field => [field, marker(id(field))]));
  const ids = textFields.map(id);

  it('escapes every text field and file name in both emails and keeps headers as typed', async () => {
    await submit(handler, multipartRequest(
      { ...common, ...markedFields },
      { documentosAdicionales: [upload(MARKED_FILE_NAME)] },
    ));

    const agent = agentEmail();
    const client = clientEmail();
    expectEscaped(agent.htmlContent, [...ids, 'file']);
    expectEscaped(client.htmlContent, [...ids, 'file']);

    // The reply link: the subject URL-encoded, the whole href escaped for the attribute.
    const href = `mailto:${CLIENT_EMAIL}?subject=${encodeURIComponent(replySubject(marker('nombreAseguradora')))}`;
    expect(agent.htmlContent).toContain(`href="${href.replace(/'/g, '&#39;')}"`);

    expect(agent.subject).toBe(`${subjectPrefix}${marker('nombreCompleto')}`);
    expect(client.to[0].name).toBe(marker('nombreCompleto'));
    expect(agent.attachment?.map(a => a.name)).toEqual([MARKED_FILE_NAME]);
  });

  it('escapes the insurance type typed under "otro"', async () => {
    await submit(handler, multipartRequest({
      ...common, ...required, nombreCompleto: 'María Gómez', tipoSeguro: 'otro', otroSeguro: marker('otroSeguro'),
    }));

    expectEscaped(agentEmail().htmlContent, ['otroSeguro']);
    expectEscaped(clientEmail().htmlContent, ['otroSeguro']);
  });

  it('keeps line breaks out of the subject, the recipient name and attachment names', async () => {
    await submit(handler, multipartRequest(
      { ...common, ...required, nombreCompleto: LINE_BREAK_NAME, tipoSeguro: 'auto' },
      { documentosAdicionales: [upload(LINE_BREAK_FILE_NAME)] },
    ));

    const agent = agentEmail();
    expect(agent.subject).toBe(`${subjectPrefix}Ana Bcc: evil@example.com X`);
    expect(clientEmail().to[0].name).toBe('Ana Bcc: evil@example.com X');
    expect(agent.attachment?.[0].name).toBe('cedula Content-Type: text/html .pdf');
  });

  it('renders when the optional fields are missing', async () => {
    await submit(handler, multipartRequest({ ...common, ...required, nombreCompleto: 'María Gómez', tipoSeguro: 'auto' }));

    expectNoMissingValueText(agentEmail().htmlContent);
    expectNoMissingValueText(clientEmail().htmlContent);
  });
});
