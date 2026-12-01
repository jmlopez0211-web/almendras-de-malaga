import { createHash, randomBytes, randomInt } from "node:crypto";

const E164_RE = /^\+[1-9][0-9]{7,14}$/;
const HEX_256_RE = /^[0-9a-f]{64}$/;

function hash(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requirePool(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("Se requiere un pool PostgreSQL");
  }
}

export function normalizeE164(value) {
  if (typeof value !== "string") throw new TypeError("phone debe ser texto E.164");
  const phone = value.trim().replace(/[\s()-]/g, "");
  if (!E164_RE.test(phone)) throw new TypeError("phone debe tener formato E.164");
  return phone;
}

export async function createWebAuthChallenge(pool, {
  phone,
  phoneNumberId,
  codeGenerator = () => String(randomInt(100000, 1000000))
}) {
  requirePool(pool);
  const phoneE164 = normalizeE164(phone);
  if (typeof phoneNumberId !== "string" || !/^\d{5,30}$/.test(phoneNumberId)) {
    throw new TypeError("WHATSAPP_PHONE_NUMBER_ID no está configurado correctamente");
  }
  const code = String(codeGenerator());
  if (!/^\d{6}$/.test(code)) throw new TypeError("El generador debe producir un código de seis cifras");
  const client = await pool.connect();
  try {
    const body = "Tu código para verificar el acceso a Almendras de Málaga es " + code +
      ". Caduca en 10 minutos. Si no has solicitado este acceso, ignora el mensaje.";
    const result = await client.query(
      "SELECT public.create_web_auth_challenge($1,$2,$3,$4) AS challenge_id",
      [phoneE164, phoneNumberId, hash(code), body]
    );
    return { challengeId: result.rows[0].challenge_id, phoneE164 };
  } finally {
    client.release();
  }
}

export async function verifyWebAuthChallenge(pool, {
  challengeId,
  phone,
  code
}) {
  requirePool(pool);
  const phoneE164 = normalizeE164(phone);
  if (typeof challengeId !== "string" || !/^[0-9a-f-]{36}$/i.test(challengeId)) {
    throw new TypeError("challengeId no es válido");
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new TypeError("El código debe contener seis cifras");
  }
  const token = randomBytes(32).toString("base64url");
  const client = await pool.connect();
  try {
    const result = await client.query(
      "SELECT public.verify_web_auth_challenge($1::uuid,$2,$3,$4) AS customer_id",
      [challengeId, phoneE164, hash(code), hash(token)]
    );
    if (!result.rows[0]?.customer_id) return null;
    return { token, customerId: result.rows[0].customer_id, phoneE164 };
  } finally {
    client.release();
  }
}

export async function resolveWebSession(pool, token) {
  requirePool(pool);
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const tokenHash = hash(token);
  if (!HEX_256_RE.test(tokenHash)) return null;
  const result = await pool.query(
    "SELECT customer_id,phone_e164 FROM public.resolve_web_session($1)",
    [tokenHash]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    customerId: row.customer_id,
    phoneE164: row.phone_e164,
    channel: "web",
    verified: true,
    verifiedBy: "whatsapp_otp"
  };
}
