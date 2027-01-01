/** Only the Rust host grants trust. This view must never upgrade a reading approval. */
export type SourceAccess = {
  allSites: boolean;
  origins: string[];
  allScriptSites?: boolean;
  scriptSites?: string[];
  recentTargets?: string[];
  lastPrefetchDenial?: string;
  requests?: [string, string][];
  sensitiveRequests?: [string, string][];
};

export function describeSourceAccess(access?: SourceAccess) {
  const labels = new Map<string, string>();
  for (const [origin] of [...(access?.requests ?? []), ...(access?.sensitiveRequests ?? [])]) {
    labels.set(origin, "旧版单项请求");
  }
  for (const origin of access?.origins ?? []) {
    labels.set(origin, labels.has(origin) ? "阅读与旧版单项请求" : "仅阅读");
  }
  for (const origin of access?.scriptSites ?? []) labels.set(origin, "阅读与脚本联网");
  const globalTrust = Boolean(access?.allScriptSites);
  const sites = globalTrust ? [] : Array.from(labels.entries());
  return {
    sites, globalTrust,
    anyTrust: Boolean(globalTrust || access?.allSites || sites.length),
    recent: access?.recentTargets ?? [],
  };
}
