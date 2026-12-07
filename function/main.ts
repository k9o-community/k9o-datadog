/**
 * Packaged sandbox function for k9o-datadog (R18 signed function image).
 *
 * Serves the Console's BFF route `GET /sync/status` only. This release declares no `webhookIngress`, so no webhook
 * frame is registered; the frame kinds the SDK server does not find a handler for are refused by the SDK.
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per
 * dispatch and arrives on the frame, so each request builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";

const EXTENSION_SLUG = "datadog";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registerBff(registry.bff, EXTENSION_SLUG);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
