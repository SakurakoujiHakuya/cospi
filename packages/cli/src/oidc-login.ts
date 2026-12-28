// issue#258:OIDC 登录会话面 —— 把 #257 的协议层接到 cospi 的落点上(认人 + 签本地票 + 发 cookie)。
// 与 oidc.ts 分文件跟 modelgw 那边同形制:`oauth.ts` 管协议、`auth.ts` 管闸;这里 `oidc.ts` 管协议、本文件管面。
// 落点纪律(设计稿 D2/D4):会话用 **cospi 本地票面**承载,不把 IdP 的 id_token 当凭据;
// 成员档案真源是 `person` 表,`identity` 表只做绑定 ⇒ 登录成功也必须先落回一个真实 person。
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Engine } from "@cospi/core";
import { cookieMaxAgeSeconds, issueToken } from "./tokens.ts";
import {
  buildAuthorizeUrl,
  checkIdToken,
  createPkce,
  exchangeCode,
  mapPerson,
  PendingAuths,
  type DiscoveryCache,
  type OidcConfig,
  type OidcDeps,
} from "./oidc.ts";

export const OIDC_LOGIN_PATH = "/v1/oidc/login";
export const OIDC_CALLBACK_PATH = "/v1/oidc/callback";

/**
 * 登录事务 cookie 名:把「回跳」绑回「同一个浏览器自己发起的那次授权请求」。
 *
 * 两条登录面都匿名可达,所以「谁发起的这次登录」必须有个浏览器侧的凭据可查,否则
 * 攻击者对自己那台 cospi 走一遍 login、自己拿码,再把回跳 URL 递给受害者就能让受害者
 * 浏览器被种上**攻击者身份**的会话(Login CSRF / 会话固定)。
 */
export const OIDC_TX_COOKIE = "cospi_oidc_tx";

/**
 * 登录两面自己的 fail-closed 条件。**SameSite 必须是 Lax 而不是 Strict**:
 * 回跳是从 IdP 那侧发起的跨站顶层导航,Strict 会让这条 cookie 根本发不回来 ⇒ 每一次正常登录都 401。
 * Lax 已经够拦:跨站子资源(iframe / XHR)一律带不上它,而顶层导航即使带上,
 * 攻击者手里的 state 也永远不等于受害者浏览器自己那条 ⇒ 等值判定照样拒。
 */
const TX_COOKIE_ATTRS = "Path=/; HttpOnly; SameSite=Lax";

/** 会话票时效缺省(小时);`oidc.json` 的 `session_ttl_h` 覆盖它。 */
const SESSION_TTL_H = 72;

export interface OidcFaceDeps extends OidcDeps {
  stateDir: string;
  engine: Engine;
  /** 每次现读 `oidc.json`(热改即生效),缺省 = 整条 OIDC 面不开。 */
  config: () => OidcConfig | undefined;
  /** 跨请求存活的两份状态:授权请求台账 + Discovery 缓存。 */
  pending: PendingAuths;
  discovery: DiscoveryCache;
}

type Reply = { status: number; error: string };

/** 登录事务 cookie 里的值(没带 = 空串)。 */
function txCookie(req: IncomingMessage): string {
  const raw = req.headers.cookie;
  if (typeof raw !== "string") return "";
  for (const pair of raw.split(";")) {
    const eq = pair.indexOf("=");
    if (eq >= 0 && pair.slice(0, eq).trim() === OIDC_TX_COOKIE) return decodeURIComponent(pair.slice(eq + 1).trim());
  }
  return "";
}

/**
 * 一次性登录事务 cookie 的清除段:回跳走完 state 就被台账吃掉了,留着这条 cookie 没有后续意义
 * ⇒ 成功回包顺手把它清掉,不给「同一个 state 再试一次」留第二次机会。
 */
const CLEARED_TX_COOKIE = `${OIDC_TX_COOKIE}=; ${TX_COOKIE_ATTRS}; Max-Age=0`;

const reply = (res: ServerResponse, status: number, error: string): void => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error }));
};

/**
 * `next` 只认站内绝对路径。放行 `//host` 或 `/\host` 等于开一个协议相对跳转,
 * 登录成功就是一次顶层导航 ⇒ 不收窄的话这一层本身就是个开放重定向。
 */
function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || raw.startsWith("\\/")) return "/panel";
  return raw;
}

/**
 * 认人:把 IdP 的声明落回一个**真实存在**的 cospi 成员。
 * 顺序 = `claim_map` 白名单 → `identity` 绑定(`oidc:<issuer>` + `sub`)→ 开关开着才自动建人。
 * 白名单指向不存在的成员算配置坏了,直接拒 ⇒ 不让外部数据凭空造出一个成员来。
 * 白名单也**不绕过吊销**:identity 那行被吊销过 ⇒ 这个 sub 就不再能以任何 cospi 成员的身份登录,
 * 换一条认人路径也不行(否则「吊销」只关掉了两条门里的一条,吊销 = 暂停)。
 */
function resolveWho(claims: Record<string, unknown>, cfg: OidcConfig, deps: OidcFaceDeps): { user: string; scope: "admin" | "chat" } | Reply {
  const listed = mapPerson(claims, cfg);
  if (listed !== null) {
    const role = deps.engine.personRole(listed);
    if (role === null) return { status: 401, error: `claim_map 指向不存在的成员:${listed}` };
    const sub = claims.sub;
    if (typeof sub === "string" && sub !== "" && deps.engine.identityRevoked(`oidc:${cfg.issuer}`, sub)) {
      return { status: 401, error: "这个 sub 的 identity 绑定已吊销 ⇒ claim_map 白名单不绕过吊销" };
    }
    return { user: listed, scope: role === "admin" ? "admin" : "chat" };
  }
  const sub = claims.sub;
  if (typeof sub !== "string" || !sub) return { status: 401, error: "id_token 缺 sub,无法定位成员" };
  const bound = deps.engine.oidcPerson(cfg.issuer, sub, cfg.auto_create_person === true);
  if (bound) return bound;
  return {
    status: 401,
    error: cfg.auto_create_person
      ? "这个 sub 之前被吊销过 ⇒ 不自动复活,要恢复请走 cospi identity bind"
      : "这个身份还没认领:先 cospi identity issue/bind 认领,或在 oidc.json 开 auto_create_person",
  };
}

/**
 * 登录两面:`GET /v1/oidc/login` 把浏览器踢去 IdP,`GET /v1/oidc/callback` 收码换票。
 *
 * 两条都**匿名可达**(还没登录自然没有票),所以 fail-closed 由这一层自己扛:
 * `state` 一次性 + 5 分钟时效 + **绑浏览器侧的一次性 tx cookie**、PKCE 强制 S256、
 * id_token 必须验签且 `nonce` 必须等于本次授权请求里那个。
 * 换到的 IdP token 一律不进 cookie —— 出去的是 cospi 自己签的票,`Principal.user` 恒为 cospi 成员 id。
 */
export async function handleOidc(req: IncomingMessage, res: ServerResponse, url: URL, deps: OidcFaceDeps): Promise<boolean> {
  if (url.pathname !== OIDC_LOGIN_PATH && url.pathname !== OIDC_CALLBACK_PATH) return false;
  const cfg = deps.config();
  if (!cfg || !cfg.issuer || !cfg.client_id) return reply(res, 503, "oidc.json 未配置,或缺 issuer/client_id"), true;
  const meta = await deps.discovery.resolve(cfg.issuer, cfg);
  if (!meta.ok) return reply(res, 502, meta.error), true;

  if (url.pathname === OIDC_LOGIN_PATH) {
    const pkce = createPkce();
    const nonce = randomBytes(16).toString("base64url");
    const state = deps.pending.issue(nonce, pkce.verifier, safeNext(url.searchParams.get("next")));
    const built = buildAuthorizeUrl(meta.value, cfg, { state, nonce, pkce });
    if (!built.ok) return reply(res, 502, built.error), true;
    res.writeHead(302, {
      location: built.value,
      // 发起登录时给这个浏览器发一条一次性 tx cookie(值 = 本次 state)。回跳必须把它带回来,
      // 否则「谁发起的登录」在服务器侧无从可查 ⇒ 别人递来的回跳会被当成自己发起的那次。
      // 时效与 state 台账同 TTL(5 分钟);SameSite 取 Lax 的理由见 TX_COOKIE_ATTRS。
      "set-cookie": `${OIDC_TX_COOKIE}=${encodeURIComponent(state)}; ${TX_COOKIE_ATTRS}; Max-Age=${PendingAuths.TTL_S}`,
    });
    res.end();
    return true;
  }

  const state = url.searchParams.get("state") ?? "";
  const row = deps.pending.consume(state);
  if (!row) return reply(res, 401, "state 不在台账里(没用过、没过期)⇒ 拒"), true;
  // 台账里查得到 ≠ 这条回跳属于**这个**浏览器:cookie 值必须等于 URL 里的 state,不回落、不放宽。
  if (txCookie(req) !== state) return reply(res, 401, "回跳的 state 与本浏览器自己的授权请求不是一对 ⇒ 拒(Login CSRF)"), true;
  const code = url.searchParams.get("code");
  if (!code) return reply(res, 400, "回跳没带 code"), true;

  const exchanged = await exchangeCode(meta.value, cfg, { code, verifier: row.verifier }, deps);
  if (!exchanged.ok) return reply(res, 401, exchanged.error), true;
  const idToken = exchanged.value.id_token;
  if (!idToken) return reply(res, 401, "Token 响应里没有 id_token ⇒ 这个 issuer 不是 OIDC 提供方,或 scopes 缺 openid"), true;
  const checked = await checkIdToken(idToken, cfg, meta.value, { nonce: row.nonce }, deps);
  if (!checked.ok) return reply(res, 401, checked.error), true;

  const who = resolveWho(checked.value.claims, cfg, deps);
  if ("error" in who) return reply(res, who.status, who.error), true;
  // 会话票不是永久凭据:到期要重新走一次 IdP,所以时效从 oidc.json 现读。
  const tk = issueToken(deps.stateDir, { user: who.user, scope: who.scope, label: "oidc 登录", ttlHours: cfg.session_ttl_h ?? SESSION_TTL_H });
  // cookie 时效跟着票面走(两源同调):Max-Age 与 expires_ts 必须同时给,
  // 否则「cookie 活着、票已死」→ 每次请求 401 空转到 cookie 自然过期。
  const maxAge = cookieMaxAgeSeconds(tk.expires_ts);
  const session = `cospi_token=${encodeURIComponent(tk.tokens[0]!)}; Path=/; HttpOnly; SameSite=Strict${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`;
  res.writeHead(302, { location: row.next, "set-cookie": [session, CLEARED_TX_COOKIE] });
  res.end();
  return true;
}
