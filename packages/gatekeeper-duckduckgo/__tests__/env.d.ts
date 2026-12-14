/// <reference types="@cloudflare/vitest-plugin/types" />
import type { DuckDuckGoGatekeeper, DuckDuckGoStore } from "../src/worker.js";
declare global {
  namespace Cloudflare {
    interface Env {
      DUCKDUCKGO_GATEKEEPER: DurableObjectNamespace<DuckDuckGoGatekeeper>;
      DUCKDUCKGO_STORE: DurableObjectNamespace<DuckDuckGoStore>;
    }
  }
}
