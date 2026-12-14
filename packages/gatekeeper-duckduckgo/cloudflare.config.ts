import {
  CAPNWEB_VALIDATE_BUILD,
  OBSERVABILITY,
  defineGadgetsWorker,
  textModules,
  type DurableObjectMigration,
  type WranglerExtras,
} from "@gadgets/scripts/worker-config";

export default defineGadgetsWorker({
  name: "gatekeeper-duckduckgo",
  compatibilityFlags: ["allow_irrevocable_stub_storage"],
  entrypoint: ".wrangler/validate/src/worker.ts",
  observability: OBSERVABILITY,
});

export const wrangler = {
  build: CAPNWEB_VALIDATE_BUILD,
  rules: textModules(["**/*.txt"]),
} satisfies WranglerExtras;

/** Workspace facets and account stores are reached through ctx.exports. */
export const migrations: DurableObjectMigration[] = [
  {
    tag: "v1",
    new_sqlite_classes: ["DuckDuckGoGatekeeper", "DuckDuckGoStore"],
  },
];
