/**
 * k9o-datadog — API key + Application key rotation.
 *
 * Operator-triggered key rotation, trigger type `key-rotation`.
 * Re-encrypts one or more of: API key, Application key, webhook shared-secret.
 *
 * The Datadog site binding is immutable after install. A full uninstall + reinstall
 * is required to change the site.
 *
 * Emits `extension.datadog.install.key_rotated` audit event on success.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { validateCredentialShape, type DatadogSite } from "./auth.ts";
import { AUDIT_EVENTS } from "./audit-events.ts";

export type RotateKeysPayload = {
  /** New API key. Omit to keep existing. */
  api_key?: string;
  /** New Application key. Omit to keep existing. */
  app_key?: string;
  /** New webhook shared-secret. Omit to keep existing. */
  webhook_secret?: string;
};

export type RotateKeysResult = {
  rotated: boolean;
  rotated_at: number;
  fields: ("api_key" | "app_key" | "webhook_secret")[];
};

type CipherRef = { ciphertext: string; keyId: string };

/**
 * rotateKeys — re-encrypt specified keys via Kibo and update install state.
 *
 * Returns the list of rotated fields. At least one field must be provided.
 * Emits `install.key_rotated` audit event.
 *
 * `currentState` is passed by reference; caller (main.ts) updates `_state` in place.
 */
export async function rotateKeys(
  payload: RotateKeysPayload,
  currentState: {
    site: DatadogSite;
    apiKeyCipher: CipherRef;
    appKeyCipher: CipherRef;
    webhookSecretCipher: CipherRef | null;
  },
  k9o: ExtensionClient,
): Promise<{
  result: RotateKeysResult;
  updatedCiphers: {
    apiKeyCipher?: CipherRef;
    appKeyCipher?: CipherRef;
    webhookSecretCipher?: CipherRef | null;
  };
}> {
  const { api_key: apiKey, app_key: appKey, webhook_secret: webhookSecret } = payload;
  if (!apiKey && !appKey && !webhookSecret) {
    throw new Error("rotateKeys: at least one of api_key, app_key, or webhook_secret must be provided.");
  }

  // Validate any new key values have the right shape before encrypting
  if (apiKey !== undefined || appKey !== undefined) {
    validateCredentialShape({
      api_key: apiKey ?? "placeholder-skip-validation",
      app_key: appKey ?? "placeholder-skip-validation",
      site: currentState.site,
    });
  }

  const rotatedFields: ("api_key" | "app_key" | "webhook_secret")[] = [];
  const updatedCiphers: {
    apiKeyCipher?: CipherRef;
    appKeyCipher?: CipherRef;
    webhookSecretCipher?: CipherRef | null;
  } = {};

  const encryptOps: [("api_key" | "app_key" | "webhook_secret"), Promise<{ data: CipherRef }>][] = [];

  if (apiKey) {
    encryptOps.push(["api_key", k9o.kibo.encrypt(apiKey, "datadog-api-key")]);
  }
  if (appKey) {
    encryptOps.push(["app_key", k9o.kibo.encrypt(appKey, "datadog-app-key")]);
  }
  if (webhookSecret) {
    encryptOps.push(["webhook_secret", k9o.kibo.encrypt(webhookSecret, "datadog-webhook-secret")]);
  }

  const settled = await Promise.all(encryptOps.map(async ([field, op]) => {
    const { data } = await op;
    return [field, data] as [typeof field, CipherRef];
  }));

  for (const [field, cipher] of settled) {
    rotatedFields.push(field);
    if (field === "api_key") updatedCiphers.apiKeyCipher = cipher;
    else if (field === "app_key") updatedCiphers.appKeyCipher = cipher;
    else updatedCiphers.webhookSecretCipher = cipher;
  }

  const rotatedAt = Date.now();
  await k9o.audit.emit(AUDIT_EVENTS.INSTALL_KEY_ROTATED, {
    site: currentState.site,
    rotated_fields: rotatedFields,
    rotated_at: rotatedAt,
  });

  return {
    result: { rotated: true, rotated_at: rotatedAt, fields: rotatedFields },
    updatedCiphers,
  };
}
