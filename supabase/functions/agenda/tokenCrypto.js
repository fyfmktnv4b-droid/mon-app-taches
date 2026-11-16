// Chiffrement du jeton de reconnexion Google avant son rangement en base
// (colonne refresh_token_enc, migration 0008). Fonctions pures : ni réseau, ni
// base ; seulement Web Crypto, présent dans Deno comme dans Node.
//
//   - AES-GCM, clé de 256 bits. La clé n'est JAMAIS dans la base ni dans le
//     dépôt : elle vit dans les secrets de la fonction, sous le nom
//     AGENDA_TOKEN_KEY_V<n> (32 octets en base64). Une copie de la base seule
//     ne permet donc pas de lire un agenda.
//   - Numéro de version de clé (colonne key_version) : pour changer de clé, on
//     ajoute AGENDA_TOKEN_KEY_V<n+1>. Les nouveaux jetons prennent la version
//     la plus haute ; les anciens restent lisibles tant que leur clé est là.
//   - Chaque texte chiffré est attaché à son compte, à son fournisseur et à sa
//     version de clé (« données associées » d'AES-GCM) : recopié dans la ligne
//     d'un autre compte, il devient illisible.
//   - Un vecteur d'initialisation neuf (12 octets au hasard) à chaque
//     chiffrement : le même jeton ne donne jamais deux fois le même texte.
//   - Aucune erreur ne contient un jeton, une clé ou le texte chiffré.
//
// Texte rangé : « <vecteur>.<texte chiffré> », en base64url.

// Même limite que la contrainte calendar_connections_token_length.
export const MAX_ENC_LENGTH = 4096;
const MAX_TOKEN_LENGTH = 2048;
const MAX_KEY_VERSION = 32767; // smallint
const KEY_NAME = /^AGENDA_TOKEN_KEY_V([1-9]\d{0,4})$/;
const KEY_VERSION = /^[1-9]\d{0,4}$/;
// 32 octets en base64 : 43 caractères puis un « = ».
const KEY_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const ENC_FORMAT = /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{23,}$/;

// code : no_key, bad_key, bad_key_version, bad_token, bad_user, bad_format,
// unknown_key_version, decrypt_failed, too_long.
export class TokenCryptoError extends Error {
  constructor(code) {
    super(`tokenCrypto : ${code}`);
    this.name = "TokenCryptoError";
    this.code = code;
  }
}

const toBase64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
function fromBase64url(text) {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

// Lit les clés dans un objet de variables d'environnement : { 1: "...", 2: "..." }.
export function keysFromEnv(env) {
  const keys = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    const version = name.match(KEY_NAME)?.[1];
    if (version && typeof value === "string" && value !== "") keys[Number(version)] = value;
  }
  return keys;
}

// rawKeys : { [version]: clé de 32 octets en base64 }. Retourne le trousseau :
// { current: version la plus haute, keys: Map(version -> clé non relisible) }.
export async function importKeyring(rawKeys) {
  const entries = Object.entries(rawKeys ?? {});
  if (entries.length === 0) throw new TokenCryptoError("no_key");
  const keys = new Map();
  for (const [name, value] of entries) {
    if (!KEY_VERSION.test(name) || Number(name) > MAX_KEY_VERSION) throw new TokenCryptoError("bad_key_version");
    if (typeof value !== "string" || !KEY_BASE64.test(value)) throw new TokenCryptoError("bad_key");
    let bytes;
    try {
      bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    } catch {
      throw new TokenCryptoError("bad_key");
    }
    if (bytes.length !== 32) throw new TokenCryptoError("bad_key");
    keys.set(Number(name), await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]));
  }
  return { current: Math.max(...keys.keys()), keys };
}

function associatedData(version, { userId, provider = "google" } = {}) {
  if (typeof userId !== "string" || userId === "") throw new TokenCryptoError("bad_user");
  if (typeof provider !== "string" || provider === "") throw new TokenCryptoError("bad_user");
  return new TextEncoder().encode(`agenda-token:v${version}:${provider}:${userId}`);
}

// owner : { userId, provider = "google" }. Retourne { enc, keyVersion } à ranger.
export async function encryptToken(keyring, token, owner) {
  if (typeof token !== "string" || token === "" || token.length > MAX_TOKEN_LENGTH) throw new TokenCryptoError("bad_token");
  const keyVersion = keyring.current;
  const additionalData = associatedData(keyVersion, owner);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, keyring.keys.get(keyVersion), new TextEncoder().encode(token));
  const enc = `${toBase64url(iv)}.${toBase64url(new Uint8Array(encrypted))}`;
  if (enc.length > MAX_ENC_LENGTH) throw new TokenCryptoError("too_long");
  return { enc, keyVersion };
}

// Retourne le jeton en clair, ou lève TokenCryptoError.
export async function decryptToken(keyring, enc, keyVersion, owner) {
  const additionalData = associatedData(keyVersion, owner);
  if (typeof enc !== "string" || enc.length > MAX_ENC_LENGTH || !ENC_FORMAT.test(enc)) throw new TokenCryptoError("bad_format");
  if (!Number.isInteger(keyVersion) || !keyring.keys.has(keyVersion)) throw new TokenCryptoError("unknown_key_version");
  try {
    const [iv, encrypted] = enc.split(".").map(fromBase64url);
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, keyring.keys.get(keyVersion), encrypted);
    return new TextDecoder("utf-8", { fatal: true }).decode(clear);
  } catch {
    // Sans l'erreur d'origine : rien de ce qui a été lu ne doit sortir d'ici.
    throw new TokenCryptoError("decrypt_failed");
  }
}

// Vrai si le jeton rangé doit être rechiffré avec la clé la plus récente.
export const needsReencrypt = (keyring, keyVersion) => keyVersion !== keyring.current;
