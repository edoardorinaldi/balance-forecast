// Cloudflare Pages Function port of api/sheets.ts (Vercel serverless).
// Same contract: POST { op, range, values, valueInputOption, deleteRange }.
// Auth: service-account JWT (RS256) signed with Web Crypto, exchanged for an access token.

const BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlText(text: string): string {
  return b64urlEncode(new TextEncoder().encode(text));
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function getAccessToken(saJson: string): Promise<string> {
  const sa = JSON.parse(saJson) as { client_email: string; private_key: string };
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64urlText(
    JSON.stringify({
      iss: sa.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  )}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${b64urlEncode(new Uint8Array(sig))}`;
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });
  if (!r.ok) throw new Error(`token error ${r.status}: ${await r.text()}`);
  const data = (await r.json()) as { access_token: string };
  return data.access_token;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function onRequestPost(context: {
  request: Request;
  env: { VITE_GOOGLE_SHEET_ID: string; GOOGLE_SERVICE_ACCOUNT_JSON: string };
}): Promise<Response> {
  const { request, env } = context;
  const spreadsheetId = env.VITE_GOOGLE_SHEET_ID;

  let body: {
    op: string;
    range?: string;
    values?: string[][];
    valueInputOption?: string;
    deleteRange?: { sheetId: number; dimension: string; startIndex: number; endIndex: number };
  };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid JSON body' }, 400);
  }
  const { op, range, values, valueInputOption, deleteRange } = body;

  let token: string;
  try {
    token = await getAccessToken(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  if (op === 'read') {
    const r = await fetch(`${BASE}/${spreadsheetId}/values/${encodeURIComponent(range!)}`, { headers });
    if (!r.ok) return json({ error: await r.text() }, r.status);
    const data = (await r.json()) as { values?: string[][] };
    return json(data.values ?? []);
  }

  if (op === 'append') {
    const url = `${BASE}/${spreadsheetId}/values/${encodeURIComponent(range!)}:append?valueInputOption=${valueInputOption ?? 'RAW'}&insertDataOption=INSERT_ROWS`;
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ values }) });
    if (!r.ok) return json({ error: await r.text() }, r.status);
    return new Response(null, { status: 200 });
  }

  if (op === 'update') {
    const url = `${BASE}/${spreadsheetId}/values/${encodeURIComponent(range!)}?valueInputOption=${valueInputOption ?? 'RAW'}`;
    const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ values }) });
    if (!r.ok) return json({ error: await r.text() }, r.status);
    return new Response(null, { status: 200 });
  }

  if (op === 'delete') {
    const r = await fetch(`${BASE}/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requests: [{ deleteDimension: { range: deleteRange } }] }),
    });
    if (!r.ok) return json({ error: await r.text() }, r.status);
    return new Response(null, { status: 200 });
  }

  return json({ error: 'unknown op' }, 400);
}

export async function onRequestGet(): Promise<Response> {
  return new Response(null, { status: 405 });
}
