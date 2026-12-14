// DuckDuckGo Search: an auto-provisioned gatekeeper whose account gives the agent a `DUCKDUCKGO_SEARCH` binding
// that searches the public web with DuckDuckGo's HTML interface. README.md explains the design.

import {
  DurableObject,
  RpcStub,
  RpcTarget,
  WorkerEntrypoint,
} from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  ActionKind,
  AgentCatalog,
  ApprovalQueue,
  Gatekeeper,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUser,
  GatekeeperUserVerifier,
  ResourceConfiguratorFrame,
  ResourceDescription,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { workerVersionTag } from "@gadgets/workshop-shared/gatekeeper";
import { fetchSearch, normalizeSearch, searchObservation } from "./search.js";
import type {
  DuckDuckGoSearchResult,
  DuckDuckGoSearchSession,
  DuckDuckGoSearchOptions,
} from "./types.js";
import TYPES_CODE from "./types.txt";

const DUCKDUCKGO_SEARCH_ICON = {
  url:
    "data:image/svg+xml," +
    encodeURIComponent(
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 256' fill='currentColor'>" +
        "<path d='M229.66 218.34l-50.07-50.06a88.11 88.11 0 1 0-11.31 11.31l50.06 50.07a8 8 0 0 0 11.32-11.32ZM40 112a72 72 0 1 1 72 72 72.08 72.08 0 0 1-72-72Z'/></svg>",
    ),
};

@validateRpc()
export class DuckDuckGoSearchSessionImpl
  extends RpcTarget
  implements DuckDuckGoSearchSession
{
  readonly #account: DurableObjectStub<DuckDuckGoStore>;
  readonly #approvalQueue: RpcStub<
    RpcTarget & Pick<ApprovalQueue, "authorizeObservation">
  >;

  constructor(
    account: DurableObjectStub<DuckDuckGoStore>,
    approvalQueue: RpcStub<
      RpcTarget & Pick<ApprovalQueue, "authorizeObservation">
    >,
  ) {
    super();
    this.#account = account;
    this.#approvalQueue = approvalQueue;
  }

  /** Searches the web, recording the query first. */
  async search(
    query: string,
    options?: DuckDuckGoSearchOptions,
  ): Promise<DuckDuckGoSearchResult[]> {
    const normalized = normalizeSearch(query, options);
    await this.#approvalQueue.authorizeObservation(
      searchObservation(normalized),
    );
    return this.#account.search(normalized.query, normalized.options);
  }

  [Symbol.dispose](): void {
    this.#approvalQueue[Symbol.dispose]();
  }
}

@validateRpc()
export class DuckDuckGoGatekeeper
  extends DurableObject<Cloudflare.Env, { accountId: string }>
  implements Gatekeeper<DuckDuckGoSearchSession>
{
  /** Describes the ambient DuckDuckGo Search binding. */
  async describe(): Promise<ResourceDescription> {
    return {
      url: "duckduckgo://web",
      title: "DuckDuckGo Search",
      snippet: "Search the public web.",
      suggestedBindingName: "DUCKDUCKGO_SEARCH",
      tsType: "DuckDuckGoSearchSession",
    };
  }

  /** Returns the agent-facing DuckDuckGoSearchSession declarations. */
  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  /** Reports that DuckDuckGo Search has no actions. */
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  /** Opens a session that records each query through `approvalQueue`. */
  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<DuckDuckGoSearchSession> {
    // The queue is disposed when this call returns, so the session keeps its own copy.
    return new DuckDuckGoSearchSessionImpl(
      this.ctx.exports.DuckDuckGoStore.getByName(this.ctx.props.accountId),
      approvalQueue.dup(),
    );
  }

  /** Returns no catalog: the binding's types say everything there is to know. */
  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return null;
  }

  /** Admits every collaborator: search results are public. */
  async addObserver(
    _id: string,
    _user: Fetcher<GatekeeperUserVerifier>,
  ): Promise<void> {}

  /** Removes a collaborator; no observer state is kept. */
  async removeObserver(_id: string): Promise<void> {}

  /** Public search has no historical access requirements. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Allows every observer: search results are public. */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    _subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return { allowedObserverIds: observers.map((observer) => observer.id) };
  }

  applyAction(_action: number): Promise<void> {
    throw new Error("DuckDuckGo Search implements no actions.");
  }

  rejectAction(_action: number): Promise<void> {
    throw new Error("DuckDuckGo Search implements no actions.");
  }

  revertAction(
    _action: number,
  ): Promise<void | {
    message?: string;
    canRetry?: boolean;
    restart?: boolean;
  }> {
    throw new Error("DuckDuckGo Search implements no actions.");
  }
}

@validateRpc()
export class DuckDuckGoAccount
  extends WorkerEntrypoint<Cloudflare.Env, { accountId: string }>
  implements GatekeeperUser
{
  /** Describes the account: an agent singleton and no management UI. */
  async describe(): Promise<AccountDescription> {
    return {
      displayName: "DuckDuckGo Search (experimental)",
      avatar: DUCKDUCKGO_SEARCH_ICON,
      singleton: { tsType: "DuckDuckGoSearchSession" },
    };
  }

  /** Returns the workspace facet class. */
  async getSingletonGatekeeperClass(): Promise<
    DurableObjectClass<Gatekeeper<DuckDuckGoSearchSession>>
  > {
    return this.ctx.exports.DuckDuckGoGatekeeper({ props: this.ctx.props });
  }

  /** Returns no URL-addressed resources. */
  async getSupportedResources(): Promise<SupportedResource[]> {
    return [];
  }

  getGatekeeperClassFor(_url: string): never {
    throw new Error("DuckDuckGo Search has no URL-addressed resources.");
  }

  startResourceConfigurator(
    _resourceUrlPattern: string,
  ): Promise<ResourceConfiguratorFrame> {
    throw new Error("DuckDuckGo Search has no URL-addressed resources.");
  }

  /** Confirms there are no resource scopes to grant. */
  async ensureResources(
    _resourceUrlPatterns: string[],
  ): Promise<{ url?: string }> {
    return {};
  }

  /** Revokes the account and discards cached searches. */
  async revoke(): Promise<void> {
    const store = this.ctx.exports.DuckDuckGoStore.getByName(
      this.ctx.props.accountId,
    );
    await store.revoke();
  }

  reconnect(): Promise<{ url: string }> {
    throw new Error("DuckDuckGo Search has no connect flow.");
  }

  commitReconnect(_stageId: string): Promise<void> {
    throw new Error("DuckDuckGo Search has no connect flow.");
  }

  /** Returns no authentication identity. */
  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  /** Mints the trivial verifier that goes with admitting every observer. */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.DuckDuckGoVerifier({});
  }
}

@validateRpc()
export class DuckDuckGoVerifier
  extends WorkerEntrypoint<Cloudflare.Env>
  implements GatekeeperUserVerifier
{
  verify(): void {}
}

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  /** Describes the auto-provisioned DuckDuckGo Search vendor. */
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "DuckDuckGo Search (experimental)",
      url: "https://duckduckgo.com/",
      logo: DUCKDUCKGO_SEARCH_ICON,
      tagline: "Search the public web",
      description:
        "Let the agent and gadgets search the public web with DuckDuckGo's HTML interface.",
      autoProvisionsAccount: true,
      providesAuth: false,
    };
  }

  /** The version tag of this Worker's running version, for the deployment's admins. */
  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  /** Mints a new account. Each account has its own cache, rate limit and revocation state. */
  @skipRpcValidation()
  async createAccount(): Promise<Fetcher<GatekeeperUser>> {
    return this.ctx.exports.DuckDuckGoAccount({
      props: { accountId: crypto.randomUUID() },
    });
  }

  connectAccount(
    _callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    throw new Error(
      "DuckDuckGo Search is auto-provisioned and has no connect flow.",
    );
  }

  /** Returns no URL-addressed resources. */
  async getSupportedResources(_options?: {
    userId?: string;
  }): Promise<SupportedResource[]> {
    return [];
  }

  /** Returns the agent-facing DuckDuckGoSearchSession declarations. */
  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

export default GatekeeperVendor;

/** Account-scoped cache and provider limits shared by all of the owner's workspaces. */
@validateRpc()
export class DuckDuckGoStore extends DurableObject<Cloudflare.Env> {
  #inFlight = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, expires INTEGER, body TEXT)",
    );
  }

  /** Searches the pinned provider. Only an already-authorized session holds this capability. */
  async search(
    query: string,
    options?: DuckDuckGoSearchOptions,
  ): Promise<DuckDuckGoSearchResult[]> {
    if (this.ctx.storage.kv.get("revoked"))
      throw new Error("DuckDuckGo account revoked.");
    const input = normalizeSearch(query, options);
    const key = JSON.stringify(input);
    const now = Date.now();
    const cached = this.ctx.storage.sql
      .exec<{ body: string }>(
        "SELECT body FROM cache WHERE key=? AND expires>?",
        key,
        now,
      )
      .toArray()[0];
    if (cached) return JSON.parse(cached.body);
    const window = this.ctx.storage.kv.get<{ start: number; count: number }>(
      "rate",
    );
    const rate =
      window && now - window.start < 60_000 ? window : { start: now, count: 0 };
    if (rate.count >= 30 || this.#inFlight >= 2) {
      throw new Error(
        "DuckDuckGo account search limit reached; try again later.",
      );
    }
    this.ctx.storage.kv.put("rate", {
      start: rate.start,
      count: rate.count + 1,
    });
    this.#inFlight++;
    try {
      const results = await fetchSearch(input);
      if (this.ctx.storage.kv.get("revoked"))
        throw new Error("DuckDuckGo account revoked.");
      this.ctx.storage.sql.exec(
        "DELETE FROM cache WHERE expires<=?",
        Date.now(),
      );
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO cache VALUES(?,?,?)",
        key,
        Date.now() + 300_000,
        JSON.stringify(results),
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM cache WHERE key NOT IN (SELECT key FROM cache ORDER BY expires DESC LIMIT 64)",
      );
      return results;
    } finally {
      this.#inFlight--;
    }
  }

  /** Revokes existing capabilities; provisioning again creates a different account. */
  async revoke(): Promise<void> {
    this.ctx.storage.kv.put("revoked", true);
    this.ctx.storage.sql.exec("DELETE FROM cache");
  }
}
