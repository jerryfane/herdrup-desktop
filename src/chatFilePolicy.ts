/** Shared, zero-dependency secret-filename policy used by chat file linking (src/chatFiles.ts)
 *  and the web interactive page sandbox (src/web/pageSandbox.ts). Aligned with Go's
 *  app/desk_chat_file.go secretExactNames and key prefixes. */

const SECRET_EXTENSIONS = new Set([
  "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ovpn", "ppk", "htpasswd", "secret", "secrets",
]);

const SECRET_BASENAMES = new Set([
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
  "authorized_keys", "known_hosts",
  "shadow", "gshadow", "passwd", "master.passwd", "sudoers",
  "htpasswd", "netrc", "_netrc", "pgpass",
  ".env", ".netrc", ".npmrc",
]);

const SECRET_KEY_PREFIXES = ["id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa."];

const SECRET_DATA_RE =
  /^(?:auth|cookies|secrets?|credentials?|application_default_credentials|tokens?|private[-_]?key|master[-_]?key|service[-_]?account(?:[-_].+)?|api[-_]?keys?)\.(?:json|ya?ml|toml|xml|ini|conf|cfg|txt|env|properties)$/i;

export function isSecretFilename(base: string): boolean {
  const lower = base.toLowerCase();
  if (SECRET_BASENAMES.has(lower)) return true;
  for (const prefix of SECRET_KEY_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  if (SECRET_DATA_RE.test(lower)) return true;
  const dot = lower.lastIndexOf(".");
  if (dot > 0 && SECRET_EXTENSIONS.has(lower.slice(dot + 1))) return true;
  return false;
}
